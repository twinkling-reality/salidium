import {
  closeSync,
  existsSync,
  type FSWatcher,
  fstatSync,
  openSync,
  readSync,
  statSync,
  watch,
} from 'node:fs';
import { opendir, stat } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { setImmediate as yieldToLoop } from 'node:timers/promises';
import type { ProviderAdapter, RecordParser } from '@salidium/adapter-kit';
import { holdsHidden } from '@salidium/core';
import { type CanonicalEvent, makeEventId } from '@salidium/protocol';
import { explainerFolder } from '../enrich/explainerFolder.ts';
import type { Logger } from '../logging/logger.ts';
import type { SessionRegistry } from '../sessions/sessionRegistry.ts';
import type { SalidiumStore } from '../storage/salidiumStore.ts';
import { storeDamage } from '../storage/storeDamage.ts';
import { MAX_INGEST_PAYLOAD_BYTES } from './limits.ts';
import { FolderWatch } from './watchFolders.ts';

interface TrackedSource {
  path: string;
  adapter: ProviderAdapter;
  sessionId: string;
  providerSessionId: string;
  agentId?: string;
  parser: RecordParser;
  offset: number;
  lineNo: number;
  inode?: number;
  remainder: Buffer;
  /** An over-limit unterminated record was warned about; ignore bytes until its newline. */
  discardingOversizedRecord: boolean;
  reading: boolean;
  dirty: boolean;
  lastActivity: number;
  /** Not read before this time, because the store is damaged where the file has its events. */
  retryAt?: number;
  /** False when the file was skipped as already-ingested; the first growth triggers a full re-parse. */
  parserSynced: boolean;
}

const CHUNK = 256 * 1024;
/** So long may files be read before other work has a turn, also when each of them is small. */
const HOLD_MS = 15;
const NEWLINE = 0x0a;
/** These two watch everything below a folder themselves. */
const WATCHES_BELOW = process.platform === 'darwin' || process.platform === 'win32';
/** What Linux calls the two limits that a watch can meet. */
const WATCH_LIMITS: Partial<Record<string, string>> = {
  ENOSPC: 'fs.inotify.max_user_watches',
  EMFILE: 'fs.inotify.max_user_instances',
};
export const SOURCE_IDLE_EVICT_MS = 60 * 60_000;

/** How long a file waits after the store turned out to be damaged. It is read from its start again. */
const DAMAGE_RETRY_MS = 10 * 60_000;

/** A database that is locked, full or unreadable, as opposed to a record that cannot be applied. */
function isStoreError(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === 'ERR_SQLITE_ERROR';
}

function isInside(path: string, root: string): boolean {
  const resolvedPath = resolve(path);
  const resolvedRoot = resolve(root);
  return resolvedPath === resolvedRoot || resolvedPath.startsWith(`${resolvedRoot}${sep}`);
}

/** Provider CLIs can persist the helper session despite their no-persistence flag. */
function isSalidiumExplainerPath(path: string): boolean {
  return isInside(path, explainerFolder());
}

/**
 * Whether Codex tells the requests and answers of a session by items only, as its first line says.
 * Nothing for a file that cannot be read now.
 */
function tellsByItems(path: string): boolean | undefined {
  try {
    const fd = openSync(path, 'r');
    try {
      const buf = Buffer.allocUnsafe(CHUNK);
      const parts: Buffer[] = [];
      let total = 0;
      for (;;) {
        const room = MAX_INGEST_PAYLOAD_BYTES - total;
        const n = readSync(fd, buf, 0, Math.min(CHUNK, room + 1), total);
        if (n <= 0) break;
        const slice = buf.subarray(0, n);
        const nl = slice.indexOf(NEWLINE);
        if (nl !== -1) {
          if (total + nl > MAX_INGEST_PAYLOAD_BYTES) return undefined;
          parts.push(Buffer.from(slice.subarray(0, nl)));
          break;
        }
        if (total + n > MAX_INGEST_PAYLOAD_BYTES) return undefined;
        parts.push(Buffer.from(slice));
        total += n;
      }
      return Buffer.concat(parts).toString('utf8').includes('"history_mode":"paginated"');
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

/**
 * Tails provider session files by byte offset. Splits records on `\n` bytes only (matching the
 * writers), tolerates partial trailing lines, detects truncation/rotation via inode and size,
 * persists cursors so a restart resumes exactly, and yields to the event loop during backfills
 * so live sessions stay responsive.
 */
export class TranscriptTailer {
  private readonly adapters: ProviderAdapter[];
  private readonly registry: SessionRegistry;
  private readonly store: SalidiumStore;
  private readonly log: Logger;
  private readonly maxRecordBytes: number;
  private readonly rootDiscoveryIntervalMs: number;
  private readonly sweepIntervalMs: number;
  private readonly sourceIdleMs: number;
  private readonly watchRoot: typeof watch | undefined;
  private readonly storeProviders: ReadonlySet<string>;
  private readonly sources = new Map<string, TrackedSource>();
  private readonly watchers = new Map<string, FSWatcher | FolderWatch>();
  private readonly watcherRetryAfter = new Map<string, number>();
  private readonly discoveredRoots = new Set<string>();
  private readonly pokeTimers = new Map<string, NodeJS.Timeout>();
  private sweepTimer: NodeJS.Timeout | undefined;
  private rescanTimer: NodeJS.Timeout | undefined;
  private rootDiscoveryTimer: NodeJS.Timeout | undefined;
  private roots: string[] = [];
  private scanInFlight: Promise<void> | undefined;
  private sweepInFlight = false;
  /** Why something new can come late, or nothing when every folder is watched. */
  unwatched: string | undefined;
  private stopped = false;
  private paused = false;
  /** When other work last had a turn. */
  private heldSince = 0;
  private startedWith: { userHome: string; historyDays: number } | undefined;
  private isReadingHalfRead = false;
  /** Sessions that went on since the start, whose other files had their secrets told once more. */
  private readonly taught = new Set<string>();

  constructor(args: {
    adapters: ProviderAdapter[];
    registry: SessionRegistry;
    store: SalidiumStore;
    log: Logger;
    /** Test seam; production uses the shared 8 MiB hostile-input ceiling. */
    maxRecordBytes?: number;
    /** Test seam; production checks for newly-created provider roots once per second. */
    rootDiscoveryIntervalMs?: number;
    /** Test seams for proving the parser-state memory bound without waiting an hour. */
    sweepIntervalMs?: number;
    sourceIdleMs?: number;
    /** Test seam for filesystems where recursive watch attachment is unavailable. */
    watchRoot?: typeof watch;
    /** Providers read from a database by the store tailer, whose re-ingest jobs are not files. */
    storeProviders?: readonly string[];
  }) {
    this.adapters = args.adapters;
    this.registry = args.registry;
    this.store = args.store;
    this.log = args.log;
    this.maxRecordBytes = args.maxRecordBytes ?? MAX_INGEST_PAYLOAD_BYTES;
    this.rootDiscoveryIntervalMs = args.rootDiscoveryIntervalMs ?? 1000;
    this.sweepIntervalMs = args.sweepIntervalMs ?? 2000;
    this.sourceIdleMs = args.sourceIdleMs ?? SOURCE_IDLE_EVICT_MS;
    this.watchRoot = args.watchRoot ?? (WATCHES_BELOW ? watch : undefined);
    this.storeProviders = new Set(args.storeProviders ?? []);
  }

  get watchedCount(): number {
    return this.sources.size;
  }

  countForProvider(providerId: string): number {
    let n = 0;
    for (const s of this.sources.values()) if (s.adapter.id === providerId) n++;
    return n;
  }

  /** Starts watching provider roots and resolves after the initial recent-file backfill. */
  start(userHome: string, historyDays: number): Promise<void> {
    this.startedWith = { userHome, historyDays };
    this.refreshRoots();
    this.ensureRootWatchers();
    // Explicit jobs are durable and bypass the ordinary age window. Process them before the
    // opportunistic recent-history scan so an adapter upgrade cannot strand old sessions.
    const initialBackfill = this.startBackfill(historyDays);
    this.sweepTimer = setInterval(() => void this.sweepActive(), this.sweepIntervalMs);
    this.sweepTimer.unref?.();
    this.rescanTimer = setInterval(() => void this.scanRoots(historyDays, false), 60_000);
    this.rescanTimer.unref?.();
    this.rootDiscoveryTimer = setInterval(() => {
      this.refreshRoots();
      if (this.ensureRootWatchers()) void this.scanRoots(historyDays, false);
    }, this.rootDiscoveryIntervalMs);
    this.rootDiscoveryTimer.unref?.();
    return initialBackfill;
  }

  private async startBackfill(historyDays: number): Promise<void> {
    await this.readOnceMore(() => this.processReingestJobs());
    if (!this.stopped && !this.paused) await this.scanRoots(historyDays, true);
    // Mostly sessions that are over, so whatever is new comes first.
    await this.readHalfRead();
  }

  private async readHalfRead(): Promise<void> {
    if (this.isReadingHalfRead) return;
    this.isReadingHalfRead = true;
    await this.readOnceMore(async () => {
      if (await this.queueHalfRead()) await this.processReingestJobs();
    });
    this.isReadingHalfRead = false;
  }

  /** What cannot be written, on a full disk as a rule, holds up nothing new. The next start tries again. */
  private async readOnceMore(read: () => Promise<void>): Promise<void> {
    try {
      await read();
    } catch (err) {
      this.log.warn('stored sessions could not be read once more', { err: String(err) });
    }
  }

  /**
   * A file that was read to its end is not opened again until it grows. Version 0.9.0 and older did
   * not see the requests and answers in the items of Codex, so a file that one of them read last is
   * read once more when it holds such items, and is noted as read by this version otherwise. True
   * when there is one to read.
   */
  private async queueHalfRead(): Promise<boolean> {
    if (!this.adapters.some((adapter) => adapter.id === 'codex')) return false;
    let isAny = false;
    let after = '';
    while (!this.stopped && !this.paused) {
      const source = this.store.nextReadByOlder('codex', after);
      if (!source) return isAny;
      after = source.path;
      // The place in the file of a removed session is still known. That session stays removed.
      const isHalfRead =
        this.store.getSession(source.sessionId) !== undefined && tellsByItems(source.path);
      if (isHalfRead) {
        this.store.enqueueReingest(source);
        isAny = true;
      } else if (isHalfRead === false) this.store.upsertSource(source);
      await yieldToLoop();
    }
    return false;
  }

  /**
   * Asks the adapters for their roots again. A provider's roots can change while the daemon runs:
   * an extra-home pattern matches each new home another tool makes. A root no longer named loses
   * its watcher; the files already tracked under it are left to the ordinary idle eviction.
   */
  private refreshRoots(): void {
    const started = this.startedWith;
    if (!started) return;
    const next: string[] = [];
    try {
      for (const adapter of this.adapters)
        for (const root of adapter.sessionRoots(started.userHome))
          if (!next.includes(root)) next.push(root);
    } catch (err) {
      // Keep the roots already known rather than dropping a provider for one bad listing.
      this.log.warn('provider roots could not be listed', { err: String(err) });
      return;
    }
    for (const [root, watcher] of this.watchers) {
      if (next.includes(root)) continue;
      watcher.close();
      this.watchers.delete(root);
      this.watcherRetryAfter.delete(root);
      this.discoveredRoots.delete(root);
    }
    for (const root of this.discoveredRoots)
      if (!next.includes(root)) this.discoveredRoots.delete(root);
    this.roots = next;
  }

  /** Attaches watchers to roots that appeared after startup and forgets roots that vanished. */
  private ensureRootWatchers(): boolean {
    if (this.stopped || this.paused) return false;
    let needsScan = false;
    for (const root of this.roots) {
      if (existsSync(root)) {
        if (!this.discoveredRoots.has(root)) {
          this.discoveredRoots.add(root);
          needsScan = true;
        }
      } else {
        this.discoveredRoots.delete(root);
      }
    }
    for (const [root, watcher] of this.watchers) {
      if (existsSync(root)) continue;
      watcher.close();
      this.watchers.delete(root);
      this.watcherRetryAfter.delete(root);
    }
    for (const root of this.roots) {
      if (this.watchers.has(root) || !existsSync(root)) continue;
      if ((this.watcherRetryAfter.get(root) ?? 0) > Date.now()) continue;
      try {
        this.watchers.set(root, this.watcherOf(root));
        this.watcherRetryAfter.delete(root);
        needsScan = true;
      } catch (err) {
        this.sayUnwatched(root, err);
        this.watcherRetryAfter.set(root, Date.now() + 60_000);
      }
    }
    return needsScan;
  }

  private watcherOf(root: string): FSWatcher | FolderWatch {
    const onFile = (path: string) => {
      if (this.stopped || this.paused) return;
      if (this.adapters.some((adapter) => adapter.matchSessionFile(path))) this.poke(path);
    };
    if (!this.watchRoot)
      return new FolderWatch(root, { onFile, onFailure: (err) => this.sayUnwatched(root, err) });
    const watcher = this.watchRoot(root, { recursive: true }, (_event, filename) => {
      if (filename) onFile(join(root, filename.toString()));
    });
    watcher.on('error', (err) => {
      this.sayUnwatched(root, err);
      watcher.close();
      this.watchers.delete(root);
      this.watcherRetryAfter.set(root, Date.now() + 60_000);
    });
    return watcher;
  }

  /** Once, and not for each of the folders that the limit of the system leaves out. */
  private sayUnwatched(root: string, err: unknown): void {
    if (this.unwatched) return;
    const limit = WATCH_LIMITS[(err as NodeJS.ErrnoException | null)?.code ?? ''];
    this.unwatched = `not every folder of the agents can be watched, so what is new there can come a minute late${limit ? `. This computer allows no more: raise ${limit} with sysctl` : ''}`;
    this.log.warn(this.unwatched, { root, err: String(err) });
  }

  /** Ensures a specific file is tracked and read now (e.g. from a hook's transcript_path). */
  track(path: string): void {
    if (this.paused) return;
    if (!this.adapters.some((a) => a.matchSessionFile(path))) return;
    this.poke(path, 0);
  }

  private poke(path: string, delayMs = 30): void {
    const existing = this.pokeTimers.get(path);
    if (existing) return;
    const t = setTimeout(() => {
      this.pokeTimers.delete(path);
      // A turn of its own, so a few new lines are read and kept without a pause. Only files that are
      // reported in the same moment share one.
      this.heldSince = performance.now();
      void this.readNow(path);
    }, delayMs);
    t.unref?.();
    this.pokeTimers.set(path, t);
  }

  /**
   * Version 0.9.0 dropped all work in a session that its retention had removed, and still moved the
   * cursor to the end. Such a file was written after the limit while the session has no record.
   */
  private passedOverWork(sessionId: string, writtenMs: number): boolean {
    const tombstone = this.store.sessionTombstone(sessionId);
    return (
      tombstone?.expired === true &&
      writtenMs > Date.parse(tombstone.cutoff) &&
      !this.store.getSession(sessionId)
    );
  }

  private ensureTracked(path: string, forceFromStart = false): TrackedSource | undefined {
    if (isSalidiumExplainerPath(path)) return undefined;
    const existing = this.sources.get(path);
    if (existing && !forceFromStart) return existing;
    if (existing?.reading) return undefined;
    if (existing) this.sources.delete(path);
    const src = this.sourceAt(path);
    if (!src) return undefined;
    const cursor = this.store.getSource(path);
    src.inode = cursor?.inode;
    // Parsers are stateful (a result record needs its call record), so a file is always parsed
    // from byte 0 and event-id dedupe makes re-ingest harmless. Files whose size and inode match
    // the persisted cursor are already fully ingested and are skipped until they grow; the first
    // growth triggers one full re-parse so parser state is complete.
    if (cursor && cursor.byteOffset > 0 && !forceFromStart) {
      try {
        const st = statSync(path);
        if (
          st.ino === cursor.inode &&
          st.size === cursor.byteOffset &&
          !this.passedOverWork(src.sessionId, st.mtimeMs)
        ) {
          src.offset = cursor.byteOffset;
          src.lineNo = cursor.lineNo;
          src.parserSynced = false;
        }
      } catch {
        /* It is read from its start, which then says why it cannot be. */
      }
    }
    this.sources.set(path, src);
    return src;
  }

  /** A session file at its start. */
  private sourceAt(path: string): TrackedSource | undefined {
    for (const adapter of this.adapters) {
      const m = adapter.matchSessionFile(path);
      if (!m) continue;
      const parser = adapter.createRecordParser({
        sessionId: m.sessionId,
        providerSessionId: m.providerSessionId,
        agentId: m.agentId,
        path,
        observedAt: new Date().toISOString(),
      });
      return {
        path,
        adapter,
        sessionId: m.sessionId,
        providerSessionId: m.providerSessionId,
        agentId: m.agentId,
        parser,
        offset: 0,
        lineNo: 0,
        inode: undefined,
        remainder: Buffer.alloc(0),
        discardingOversizedRecord: false,
        reading: false,
        dirty: false,
        lastActivity: Date.now(),
        parserSynced: true,
      };
    }
    return undefined;
  }

  /**
   * Lets the session know what this file shows to be a secret, and stores nothing. The files of one
   * session are read one after another, and what a helper read from an `.env` can stand in the file
   * of the agent that sent it, which is read before.
   */
  private async teachFrom(path: string): Promise<void> {
    const src = isSalidiumExplainerPath(path) ? undefined : this.sourceAt(path);
    if (!src) return;
    try {
      await this.readOnce(src, 'ingest', this.registry.teacher(src.sessionId));
    } catch (err) {
      this.log.warn('a file could not be read ahead', { path, err: String(err) });
    }
  }

  /**
   * After a start nobody knows any more what the other files of a session showed to be a secret.
   * Those in which something was hidden are read once more before the session goes on.
   */
  private async teachFromOthers({ sessionId, path }: TrackedSource): Promise<void> {
    if (this.taught.has(sessionId)) return;
    this.taught.add(sessionId);
    if (this.store.sourcesForSession(sessionId).every((source) => source.path === path)) return;
    const latest = this.store.latestSeq(sessionId);
    const hiding = new Set<string>();
    for (let after = -1; after < latest; ) {
      const events = this.store.eventsAfter(sessionId, after, latest, 1000);
      if (events.length === 0) break;
      for (const event of events) {
        const file = event.source.ref?.path;
        if (file && file !== path && !hiding.has(file) && holdsHidden(JSON.stringify(event)))
          hiding.add(file);
      }
      after = events.at(-1)?.seq ?? latest;
      await this.giveWay();
    }
    for (const file of hiding) await this.teachFrom(file);
  }

  private async readNow(
    path: string,
    opts: { forceFromStart?: boolean; fingerprintOrigin?: 'ingest' | 'backfill' } = {},
  ): Promise<boolean> {
    if (this.stopped || this.paused) return false;
    const src = this.ensureTracked(path, opts.forceFromStart);
    if (!src) return false;
    if (src.reading) {
      src.dirty = true;
      return false;
    }
    if (src.retryAt !== undefined && Date.now() < src.retryAt) return false;
    src.retryAt = undefined;
    src.reading = true;
    let complete = true;
    try {
      do {
        src.dirty = false;
        complete = (await this.readOnce(src, opts.fingerprintOrigin ?? 'ingest')) && complete;
      } while (src.dirty && !this.stopped && !this.paused);
    } catch (err) {
      this.log.warn('tail read failed', { path, err: String(err) });
      complete = false;
      // The offset is already past the lines the store refused, and the next good read would save a
      // cursor beyond them. Read the file again from its start; event ids make that harmless. Any
      // other error would only repeat, so the read goes on after it.
      if (isStoreError(err)) {
        src.offset = 0;
        src.parserSynced = false;
        // Damage does not pass by itself, so the whole file is not read again at every sweep.
        if (storeDamage(err)) src.retryAt = Date.now() + DAMAGE_RETRY_MS;
      }
    } finally {
      src.reading = false;
    }
    return complete;
  }

  private async readOnce(
    src: TrackedSource,
    fingerprintOrigin: 'ingest' | 'backfill',
    teach?: (events: CanonicalEvent[]) => void,
  ): Promise<boolean> {
    let fd: number;
    try {
      fd = openSync(src.path, 'r');
    } catch {
      return false; // deleted or unreadable
    }
    try {
      const st = fstatSync(fd);
      if ((src.inode !== undefined && st.ino !== src.inode) || st.size < src.offset) {
        // Rotated or truncated: start over; dedupe makes re-ingest harmless.
        src.offset = 0;
        src.lineNo = 0;
        src.remainder = Buffer.alloc(0);
        src.discardingOversizedRecord = false;
        src.parser = src.adapter.createRecordParser({
          sessionId: src.sessionId,
          providerSessionId: src.providerSessionId,
          agentId: src.agentId,
          path: src.path,
          observedAt: new Date().toISOString(),
        });
        src.parserSynced = true;
      }
      src.inode = st.ino;
      if (st.size === src.offset) return true;
      if (!src.parserSynced) {
        // Skipped as already-ingested but it grew: parse from the start so parser state is complete.
        src.offset = 0;
        src.lineNo = 0;
        src.remainder = Buffer.alloc(0);
        src.discardingOversizedRecord = false;
        src.parser = src.adapter.createRecordParser({
          sessionId: src.sessionId,
          providerSessionId: src.providerSessionId,
          agentId: src.agentId,
          path: src.path,
          observedAt: new Date().toISOString(),
        });
        src.parserSynced = true;
      }
      if (src.offset === 0 && !teach) await this.teachFromOthers(src);
      const buf = Buffer.allocUnsafe(CHUNK);
      let position = src.offset;
      while (position < st.size && !this.stopped && !this.paused) {
        const n = readSync(fd, buf, 0, CHUNK, position);
        if (n <= 0) break;
        position += n;
        const incoming = buf.subarray(0, n);
        let incomingStart = 0;
        const events: CanonicalEvent[] = [];
        if (src.discardingOversizedRecord) {
          const nl = incoming.indexOf(NEWLINE);
          if (nl === -1) {
            // The warning was emitted when the limit was crossed. Advance without retaining any
            // of this hostile newline-free record; memory stays bounded by the fixed read chunk.
            src.offset = position;
            src.lastActivity = Date.now();
            await this.giveWay();
            continue;
          }
          src.discardingOversizedRecord = false;
          src.lineNo += 1;
          incomingStart = nl + 1;
        }
        const remaining = incoming.subarray(incomingStart);
        const data = src.remainder.length
          ? Buffer.concat([src.remainder, remaining])
          : Buffer.from(remaining);
        let start = 0;
        for (;;) {
          const nl = data.indexOf(NEWLINE, start);
          if (nl === -1) break;
          const length = nl - start;
          if (length > this.maxRecordBytes) {
            events.push(this.oversizedRecordWarning(src));
          } else {
            const line = data.subarray(start, nl).toString('utf8');
            try {
              const evs = src.parser.parseRecord(line, src.lineNo);
              if (evs.length) events.push(...evs);
            } catch (err) {
              this.log.warn('parser threw', { path: src.path, line: src.lineNo, err: String(err) });
            }
          }
          src.lineNo += 1;
          start = nl + 1;
        }
        // Everything read so far is either parsed or held in `remainder`; the file offset
        // advances to `position` so partial-line bytes are never read from disk twice.
        const tail = data.subarray(start);
        if (tail.length > this.maxRecordBytes) {
          events.push(this.oversizedRecordWarning(src));
          src.remainder = Buffer.alloc(0);
          src.discardingOversizedRecord = true;
        } else {
          src.remainder = Buffer.from(tail);
        }
        src.offset = position;
        if (events.length)
          if (teach) teach(events);
          else this.registry.ingest(src.sessionId, events, { fingerprintOrigin });
        src.lastActivity = Date.now();
        await this.giveWay();
      }
      if (teach) return true;
      // The cursor is the recovery boundary. Persist every accepted event before advancing it;
      // otherwise a process exit in the coordinator's write-behind window makes the file look
      // fully ingested even though its newest events never reached SQLite. A failed flush leaves
      // the older cursor in place, so restart/retry safely re-parses and dedupes the records.
      if (!this.registry.flush(src.sessionId)) return false;
      const isNew = !src.agentId && !this.store.getSource(src.path);
      this.store.upsertSource({
        path: src.path,
        sessionId: src.sessionId,
        provider: src.adapter.id,
        agentId: src.agentId,
        inode: src.inode,
        byteOffset: src.offset,
        lineNo: src.lineNo,
      });
      // The page of the session names this file. Its entries were told before the store knew of it, and
      // perhaps none comes after them, so an open page is told to ask once more.
      if (isNew) this.registry.announce(src.sessionId);
      return src.offset >= st.size;
    } finally {
      closeSync(fd);
    }
  }

  private async processReingestJobs(): Promise<void> {
    const jobs = this.store
      .pendingReingestJobs()
      .filter((job) => !this.storeProviders.has(job.provider));
    if (jobs.length) this.log.info('re-ingesting transcript evidence', { files: jobs.length });
    for (const job of jobs) {
      if (this.stopped || this.paused) return;
      this.store.startReingestJob(job.id);
      if (!existsSync(job.path)) {
        this.store.finishReingestJob(job.id, 'missing', 'provider file no longer exists');
        this.log.warn('re-ingest source missing', { path: job.path, sessionId: job.sessionId });
        continue;
      }
      const matched = this.adapters.some((adapter) => adapter.matchSessionFile(job.path));
      if (!matched) {
        this.store.finishReingestJob(job.id, 'failed', 'no enabled adapter accepts this path');
        continue;
      }
      const complete = await this.readNow(job.path, {
        forceFromStart: true,
        fingerprintOrigin: 'backfill',
      });
      this.store.finishReingestJob(
        job.id,
        complete ? 'completed' : 'failed',
        complete ? undefined : 'read or persistence failed; retry on next daemon start',
      );
    }
  }

  private oversizedRecordWarning(src: TrackedSource): CanonicalEvent {
    this.log.warn('oversized transcript record skipped', {
      path: src.path,
      line: src.lineNo,
      limitBytes: this.maxRecordBytes,
    });
    const { sessionId, agentId, lineNo } = src;
    const short = makeEventId(sessionId, 'ingest', 'warning', 'truncated-record', lineNo);
    // The file of a helper has lines of its own. Version 0.9.0 gave it the short name all the same.
    const isShort =
      !agentId || this.registry.eventById(sessionId, short)?.source.ref?.path === src.path;
    return {
      id: isShort
        ? short
        : makeEventId(sessionId, 'ingest', 'warning', 'truncated-record', agentId, lineNo),
      sessionId: src.sessionId,
      ts: new Date().toISOString(),
      tsSource: 'ingest',
      source: {
        provider: src.adapter.id,
        channel: src.adapter.id === 'codex' ? 'rollout' : 'transcript',
        ref: { path: src.path, line: src.lineNo },
      },
      kind: 'ingest.warning',
      code: 'truncated-record',
      detail: `provider record exceeded ${this.maxRecordBytes} bytes and was skipped`,
    };
  }

  private async giveWay(): Promise<void> {
    if (performance.now() - this.heldSince < HOLD_MS) return;
    await yieldToLoop();
    this.heldSince = performance.now();
  }

  private async sweepActive(): Promise<void> {
    if (this.stopped || this.paused || this.sweepInFlight) return;
    this.sweepInFlight = true;
    try {
      const now = Date.now();
      for (const [path, src] of this.sources) {
        // Stateful parsers retain tool-call maps. Once a source is idle, its durable cursor is
        // enough: a recursive watch or later scan recreates the parser and replays from byte zero
        // on growth.
        if (now - src.lastActivity > this.sourceIdleMs) {
          if (!src.reading && !this.pokeTimers.has(path)) this.sources.delete(path);
          continue;
        }
        try {
          const st = await stat(src.path);
          if (st.size !== src.offset || st.ino !== src.inode) this.poke(src.path, 0);
        } catch {
          /* gone */
        }
      }
    } finally {
      this.sweepInFlight = false;
    }
  }

  private async scanRoots(historyDays: number, initial: boolean): Promise<void> {
    if (this.scanInFlight) return this.scanInFlight;
    const scan = this.performScan(historyDays, initial).finally(() => {
      if (this.scanInFlight === scan) this.scanInFlight = undefined;
    });
    this.scanInFlight = scan;
    return scan;
  }

  private async performScan(historyDays: number, initial: boolean): Promise<void> {
    if (this.paused) return;
    this.ensureRootWatchers();
    let isWhole = this.roots.every((root) => this.watchers.has(root) || !existsSync(root));
    for (const watcher of this.watchers.values()) {
      if (!(watcher instanceof FolderWatch)) continue;
      watcher.tryAgain();
      isWhole &&= watcher.isWhole;
    }
    if (isWhole) this.unwatched = undefined;
    const cutoff = Math.max(0, Date.now() - historyDays * 24 * 60 * 60_000);
    const found: Array<{ path: string; mtime: number }> = [];
    for (const root of this.roots) {
      for await (const path of walk(root)) {
        if (!this.adapters.some((a) => a.matchSessionFile(path))) continue;
        try {
          const st = await stat(path);
          if (st.mtimeMs >= cutoff) found.push({ path, mtime: st.mtimeMs });
        } catch {
          /* ignore */
        }
      }
    }
    found.sort((a, b) => b.mtime - a.mtime);
    if (initial) this.log.info('backfilling transcripts', { files: found.length, historyDays });
    const bySession = Map.groupBy(found, ({ path }) => this.sessionOf(path));
    const known = new Set<string>();
    for (const f of found) {
      if (this.stopped || this.paused) return;
      if (!(await this.isToRead(f.path, initial))) continue;
      known.add(f.path);
      for (const { path } of bySession.get(this.sessionOf(f.path)) ?? []) {
        if (known.has(path) || !(await this.isToRead(path, initial))) continue;
        known.add(path);
        await this.teachFrom(path);
      }
      await this.readNow(f.path);
    }
    if (initial) this.log.info('backfill complete', { files: found.length });
  }

  private sessionOf(path: string): string | undefined {
    return this.adapters
      .map((adapter) => adapter.matchSessionFile(path)?.sessionId)
      .find((id) => id !== undefined);
  }

  private async isToRead(path: string, initial: boolean): Promise<boolean> {
    if (!initial && this.sources.has(path)) return false;
    // Do not recreate an evicted parser for a file whose durable cursor already covers the exact
    // inode and byte length. A watch event or a later scan will read it when it changes.
    const cursor = this.store.getSource(path);
    if (!cursor) return true;
    try {
      const current = await stat(path);
      if (current.ino !== cursor.inode || current.size !== cursor.byteOffset) return true;
      const sessionId = this.sessionOf(path);
      return initial && sessionId !== undefined && this.passedOverWork(sessionId, current.mtimeMs);
    } catch {
      return false;
    }
  }

  pause(): void {
    this.paused = true;
    for (const timer of this.pokeTimers.values()) clearTimeout(timer);
    this.pokeTimers.clear();
  }

  resume(): void {
    if (!this.paused || this.stopped) return;
    this.paused = false;
    const started = this.startedWith;
    if (!started) return;
    // A pause that stood at the start left these out as well.
    void this.scanRoots(started.historyDays, false).then(() => this.readHalfRead());
    for (const source of this.sources.values()) this.poke(source.path, 0);
  }

  stop(): void {
    this.stopped = true;
    for (const watcher of this.watchers.values()) watcher.close();
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    if (this.rescanTimer) clearInterval(this.rescanTimer);
    if (this.rootDiscoveryTimer) clearInterval(this.rootDiscoveryTimer);
    for (const t of this.pokeTimers.values()) clearTimeout(t);
  }
}

async function* walk(dir: string): AsyncGenerator<string> {
  let entries: Awaited<ReturnType<typeof opendir>>;
  try {
    entries = await opendir(dir);
  } catch {
    return;
  }
  for await (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      for await (const child of walk(p)) yield child;
    } else if (e.isFile()) yield p;
  }
}
