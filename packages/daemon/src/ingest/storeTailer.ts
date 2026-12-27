import { statSync } from 'node:fs';
import { setImmediate as yieldToLoop } from 'node:timers/promises';
import type { StoreCursor, StoreRawRecord, StoreSource } from '@salidium/adapter-kit';
import type { CanonicalEvent, EventSource, ProviderId } from '@salidium/protocol';
import type { Logger } from '../logging/logger.ts';
import type { SessionRegistry } from '../sessions/sessionRegistry.ts';
import type { ReingestJob, SalidiumStore } from '../storage/salidiumStore.ts';
import { MAX_INGEST_PAYLOAD_BYTES } from './limits.ts';
import { sourceToStoreCursor, storeCursorToSource, storePathOf } from './storeCursors.ts';

export interface StoreProvider {
  id: ProviderId;
  source: StoreSource;
}

interface Tracked {
  provider: StoreProvider;
  path: string;
  /** Size and modification time of the source's change indicators at the last completed read. */
  signature: string;
  cursors: Map<string, StoreCursor>;
  /** Titles that wait until all is read, by the key of the cursor. */
  titles: Map<string, { sessionId: string; events: CanonicalEvent[] }>;
  /** Cursors held back in memory until their deferred titles are ingested and flushed. */
  pendingCursors: Map<string, StoreCursor>;
}

const DEFAULT_POLL_MS = 1000;
const DEFAULT_ROW_BUDGET = 2000;
const MAX_RETRY_MS = 60_000;
const MAX_ROUNDS_PER_TICK = 500;

/**
 * Polls providers whose durable record is a local database. The source reads; this class decides
 * when, persists every accepted batch before advancing its cursor (as the transcript tailer does
 * for byte offsets), and leaves the database alone while it has not changed.
 *
 * A poll is cheap when nothing happened: it compares the size and modification time of the store
 * and its write-ahead log and returns. When they move, the source reads only sessions whose
 * durable sequence moved.
 */
export class StoreTailer {
  private readonly providers: readonly StoreProvider[];
  private readonly registry: SessionRegistry;
  private readonly store: SalidiumStore;
  private readonly log: Logger;
  private readonly env: NodeJS.ProcessEnv;
  private readonly pollIntervalMs: number;
  private readonly rowBudget: number;
  /** Per provider and store path (`trackKey`): one provider may read several stores. */
  private readonly tracked = new Map<string, Tracked>();
  /** Sessions of which it is known what was hidden in them. */
  private readonly taught = new Set<string>();
  private readonly failures = new Map<
    string,
    { attempts: number; retryAt: number; message: string }
  >();
  private timer: NodeJS.Timeout | undefined;
  private inFlight: Promise<void> | undefined;
  private startedWith: { userHome: string; historyDays: number } | undefined;
  private paused = false;
  private stopped = false;

  constructor(args: {
    providers: readonly StoreProvider[];
    registry: SessionRegistry;
    store: SalidiumStore;
    log: Logger;
    /** Environment used to locate stores (XDG_DATA_HOME). Test seam; production uses process.env. */
    env?: NodeJS.ProcessEnv;
    pollIntervalMs?: number;
    rowBudget?: number;
  }) {
    this.providers = args.providers;
    this.registry = args.registry;
    this.store = args.store;
    this.log = args.log;
    this.env = args.env ?? process.env;
    this.pollIntervalMs = args.pollIntervalMs ?? DEFAULT_POLL_MS;
    this.rowBudget = args.rowBudget ?? DEFAULT_ROW_BUDGET;
  }

  /** Providers this tailer owns; the transcript tailer leaves their re-ingest jobs alone. */
  get providerIds(): ProviderId[] {
    return this.providers.map((p) => p.id);
  }

  countForProvider(providerId: string): number {
    let n = 0;
    for (const tracked of this.tracked.values())
      if (tracked.provider.id === providerId) n += tracked.cursors.size;
    return n;
  }

  /** Reads re-ingest jobs, then the history window, then keeps polling. */
  start(userHome: string, historyDays: number): Promise<void> {
    this.startedWith = { userHome, historyDays };
    if (this.providers.length === 0) return Promise.resolve();
    const initial = this.run(true);
    this.timer = setInterval(() => void this.run(false), this.pollIntervalMs);
    this.timer.unref?.();
    return initial;
  }

  pause(): void {
    this.paused = true;
  }

  /** Whether nothing was written to this store since it was read to its end. */
  hasRead(path: string): boolean {
    return [...this.tracked.values()].some(
      (t) => t.path === path && t.signature === this.signature(t.provider, path),
    );
  }

  resume(): void {
    if (this.stopped) return;
    this.paused = false;
    void this.run(false);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
  }

  /** Waits for a poll in progress; a test seam for "nothing is being read now". */
  async idle(): Promise<void> {
    await this.inFlight;
  }

  /** Runs one poll now. Test seam; production polls on its interval. */
  pollNow(): Promise<void> {
    return this.run(false);
  }

  /**
   * Re-reads a record an event cites, for the raw-evidence view. Undefined when the event's
   * provider is not a store-backed provider this tailer serves (it is disabled or not one).
   */
  readRawRecord(
    providerId: string,
    ref: NonNullable<EventSource['ref']>,
  ): StoreRawRecord | undefined {
    const provider = this.providers.find((p) => p.id === providerId);
    if (!provider || !this.startedWith) return undefined;
    const paths = provider.source.locateAll({ userHome: this.startedWith.userHome, env: this.env });
    // Only a store located now is ever opened. A reference to any other file is handed to the
    // source with a located store, which refuses it in its own words.
    const path = paths.find((p) => p === ref.path) ?? paths[0];
    if (!path) return { raw: undefined, reason: 'provider store no longer on disk' };
    return provider.source.readRawRecord(path, ref);
  }

  private run(initial: boolean): Promise<void> {
    if (this.inFlight) return this.inFlight;
    const run = this.pollAll(initial).finally(() => {
      if (this.inFlight === run) this.inFlight = undefined;
    });
    this.inFlight = run;
    return run;
  }

  private async pollAll(initial: boolean): Promise<void> {
    const started = this.startedWith;
    if (!started || this.stopped || this.paused) return;
    for (const provider of this.providers) {
      if (this.stopped || this.paused) return;
      let paths: string[];
      try {
        paths = provider.source.locateAll({ userHome: started.userHome, env: this.env });
      } catch (error) {
        this.log.warn('provider stores could not be listed', {
          provider: provider.id,
          err: String(error),
        });
        continue;
      }
      // Stores no longer located are forgotten, so a tool that removes its folders frees them.
      for (const [key, tracked] of this.tracked)
        if (tracked.provider.id === provider.id && !paths.includes(tracked.path)) {
          this.tracked.delete(key);
          this.failures.delete(key);
        }
      this.settleOrphanedJobs(provider, paths);
      for (const path of paths) {
        if (this.stopped || this.paused) return;
        const key = trackKey(provider.id, path);
        const failure = this.failures.get(key);
        if (failure && Date.now() < failure.retryAt) continue;
        try {
          await this.pollStore(provider, path, started, initial);
          if (failure) {
            this.failures.delete(key);
            this.log.info('provider store readable again', { provider: provider.id });
          }
        } catch (error) {
          // A store being migrated, locked by its writer, or in a shape this version cannot read is
          // retried with backoff, and the same error is logged once rather than on every tick. Each
          // store backs off alone, so one unreadable store does not hold back the others.
          const message = String(error);
          const attempts = (failure?.attempts ?? 0) + 1;
          const delay = Math.min(MAX_RETRY_MS, this.pollIntervalMs * 2 ** Math.min(attempts, 10));
          this.failures.set(key, { attempts, retryAt: Date.now() + delay, message });
          if (failure?.message !== message)
            this.log.warn('provider store could not be read', {
              provider: provider.id,
              err: message,
              retryInMs: delay,
            });
        }
      }
    }
  }

  /** Re-ingest jobs whose store is not located now cannot run; they are closed as missing. */
  private settleOrphanedJobs(provider: StoreProvider, paths: readonly string[]): void {
    for (const job of this.store.pendingReingestJobs()) {
      if (job.provider !== provider.id || jobStore(job, paths) !== undefined) continue;
      this.store.startReingestJob(job.id);
      this.store.finishReingestJob(job.id, 'missing', 'provider store no longer exists');
    }
  }

  private signature(provider: StoreProvider, path: string): string {
    return provider.source
      .changeIndicators(path)
      .map((file) => {
        try {
          const st = statSync(file);
          return `${st.ino}:${st.size}:${st.mtimeMs}`;
        } catch {
          return '-';
        }
      })
      .join('|');
  }

  private trackedFor(provider: StoreProvider, path: string): Tracked {
    const key = trackKey(provider.id, path);
    const existing = this.tracked.get(key);
    if (existing) return existing;
    const cursors = new Map<string, StoreCursor>();
    for (const source of this.store.allSources()) {
      if (source.provider !== provider.id || storePathOf(source.path) !== path) continue;
      const cursor = sourceToStoreCursor(source);
      if (cursor) cursors.set(cursor.key, cursor);
    }
    const tracked: Tracked = {
      provider,
      path,
      signature: '',
      cursors,
      titles: new Map(),
      pendingCursors: new Map(),
    };
    this.tracked.set(key, tracked);
    return tracked;
  }

  private async pollStore(
    provider: StoreProvider,
    path: string,
    started: { userHome: string; historyDays: number },
    initial: boolean,
  ): Promise<void> {
    const jobs = this.store
      .pendingReingestJobs()
      .filter((job) => job.provider === provider.id && jobStore(job, [path]) === path);
    const tracked = this.trackedFor(provider, path);
    let origin: 'ingest' | 'backfill' = 'ingest';
    if (jobs.length) {
      this.log.info('re-ingesting provider store evidence', {
        provider: provider.id,
        jobs: jobs.length,
      });
      for (const job of jobs) {
        this.store.startReingestJob(job.id);
        this.forget(tracked, job);
      }
      origin = 'backfill';
      tracked.signature = '';
    }
    const signature = this.signature(provider, path);
    if (!initial && !jobs.length && signature === tracked.signature) return;
    const activeSinceMs = Math.max(0, Date.now() - started.historyDays * 24 * 60 * 60_000);
    let complete = true;
    const failedSessions = new Set<string>();
    for (let round = 0; ; round++) {
      if (this.stopped || this.paused) {
        complete = false;
        break;
      }
      // A backstop: a source that keeps asking for more is read again on the next tick rather
      // than holding this one, and the providers after it, forever.
      if (round >= MAX_ROUNDS_PER_TICK) {
        complete = false;
        this.log.warn('provider store read did not finish in one tick', {
          provider: provider.id,
        });
        break;
      }
      const result = provider.source.poll({
        path,
        activeSinceMs,
        cursors: tracked.cursors,
        observedAt: new Date().toISOString(),
        maxRecordBytes: MAX_INGEST_PAYLOAD_BYTES,
        rowBudget: this.rowBudget,
      });
      for (const [sessionId, batches] of Map.groupBy(
        result.batches,
        ({ cursor }) => cursor.sessionId,
      )) {
        if (this.isMore(sessionId, batches) && !(await this.readAgain(tracked, sessionId))) {
          complete = false;
          failedSessions.add(sessionId);
          break;
        }
        // A helper is read after the agent that sent it, which can repeat what the helper found.
        for (const { events } of batches.slice(1)) this.registry.teacher(sessionId)(events);
        for (const { events, cursor } of batches) {
          const titles = events.filter(isTitle);
          const others = events.filter((event) => !isTitle(event));
          if (others.length) this.registry.ingest(sessionId, others, { fingerprintOrigin: origin });
          // The cursor is the recovery boundary: persist the events first. On failure the old cursor
          // stays, and the next poll reads the same rows again; event ids make that harmless.
          if (!this.registry.flush(sessionId)) {
            complete = false;
            failedSessions.add(sessionId);
            continue;
          }
          const priorTitles = tracked.titles.get(cursor.key);
          // A session can go on in the next round, and only there show that its title holds a secret.
          if (titles.length > 0 || priorTitles) {
            if (titles.length > 0) {
              tracked.titles.set(cursor.key, {
                sessionId,
                events: priorTitles ? mergeTitles(priorTitles.events, titles) : titles,
              });
            }
            // Advance the in-memory cursor so the next round moves forward, but hold durable
            // persistence until the deferred titles are ingested and flushed.
            tracked.pendingCursors.set(cursor.key, cursor);
            tracked.cursors.set(cursor.key, cursor);
          } else {
            this.store.upsertSource(storeCursorToSource(cursor, provider.id));
            tracked.cursors.set(cursor.key, cursor);
          }
        }
      }
      if (!result.more) {
        const flushed = new Map<string, boolean>();
        const flushOnce = (sessionId: string): boolean => {
          if (failedSessions.has(sessionId)) return false;
          const known = flushed.get(sessionId);
          if (known !== undefined) return known;
          const ok = this.registry.flush(sessionId);
          flushed.set(sessionId, ok);
          return ok;
        };
        for (const { sessionId, events } of tracked.titles.values()) {
          if (failedSessions.has(sessionId) || events.length === 0) continue;
          this.registry.ingest(sessionId, events, { fingerprintOrigin: origin });
        }
        for (const [key, entry] of [...tracked.titles]) {
          if (!flushOnce(entry.sessionId)) {
            complete = false;
            continue;
          }
          tracked.titles.delete(key);
        }
        for (const [key, cursor] of [...tracked.pendingCursors]) {
          if (tracked.titles.has(key) || !flushOnce(cursor.sessionId)) {
            complete = false;
            continue;
          }
          this.store.upsertSource(storeCursorToSource(cursor, provider.id));
          tracked.pendingCursors.delete(key);
        }
        break;
      }
      // Each round is bounded in rows, bytes and time; yield after every one so requests are served.
      await yieldToLoop();
    }
    if (complete) tracked.signature = signature;
    for (const job of jobs)
      this.store.finishReingestJob(
        job.id,
        complete ? 'completed' : 'failed',
        complete ? undefined : 'read or persistence failed; retry on next daemon start',
      );
  }

  /** A title is told at each start, so only one that is not stored yet shows that a session goes on. */
  private isMore(sessionId: string, batches: ReadonlyArray<{ events: CanonicalEvent[] }>): boolean {
    const events = batches.flatMap((batch) => batch.events);
    const titles = events.filter(isTitle).map(({ id }) => id);
    return (
      events.some(({ kind }) => !kind.startsWith('session.')) ||
      this.store.existingEventIds(sessionId, titles).length < new Set(titles).size
    );
  }

  /**
   * After a start nobody knows any more what a session showed to be a secret. So one that goes on is
   * read once more from its first row, as the files of other programs are, and stores nothing new
   * with that. Whether it was read to its end.
   */
  private async readAgain({ provider, path, cursors }: Tracked, sessionId: string) {
    if (this.taught.has(sessionId)) return true;
    const read = [...cursors].filter(([, one]) => one.sessionId === sessionId && one.position >= 0);
    const again = new Map(read.map(([key, one]) => [key, { ...one, position: -1, count: 0 }]));
    for (let isMore = again.size > 0; isMore; await yieldToLoop()) {
      if (this.stopped || this.paused) return false;
      const { batches, more } = provider.source.poll({
        path,
        // Only the rows of this session.
        activeSinceMs: Number.POSITIVE_INFINITY,
        cursors: again,
        observedAt: new Date().toISOString(),
        maxRecordBytes: MAX_INGEST_PAYLOAD_BYTES,
        rowBudget: this.rowBudget,
      });
      for (const { cursor, events } of batches) {
        const ids = events.map(({ id }) => id);
        const stored = new Set(this.store.existingEventIds(sessionId, ids));
        this.registry.ingest(
          sessionId,
          events.filter(({ id }) => stored.has(id)),
        );
        again.set(cursor.key, cursor);
      }
      isMore = more && batches.length > 0;
    }
    this.taught.add(sessionId);
    return true;
  }

  /**
   * A re-ingest job reads its session (or, for the store path itself, every session Salidium has
   * read) again from the first row. The cursor is reset rather than dropped, so a session older
   * than the history window is still read.
   */
  private forget(tracked: Tracked, job: ReingestJob): void {
    // The whole store first: its own path may contain `#`, which would confuse the key parser.
    const wholeStore = job.path === tracked.path;
    if (!wholeStore && storePathOf(job.path) !== tracked.path) return;
    for (const [key, cursor] of tracked.cursors) {
      if (wholeStore || key === job.path || cursor.sessionId === job.sessionId)
        tracked.cursors.set(key, { ...cursor, position: -1, count: 0 });
    }
    for (const [key, entry] of [...tracked.titles]) {
      if (wholeStore || key === job.path || entry.sessionId === job.sessionId)
        tracked.titles.delete(key);
    }
    for (const [key, cursor] of [...tracked.pendingCursors]) {
      if (wholeStore || key === job.path || cursor.sessionId === job.sessionId)
        tracked.pendingCursors.delete(key);
    }
  }
}

function mergeTitles(
  existing: readonly CanonicalEvent[],
  incoming: readonly CanonicalEvent[],
): CanonicalEvent[] {
  const byId = new Map(existing.map((event) => [event.id, event]));
  for (const event of incoming) byId.set(event.id, event);
  return [...byId.values()];
}

/**
 * OpenCode makes the title of a session from what was said in it, so it can repeat a secret that
 * only the entries show to be one. It is stored behind them.
 */
const isTitle = (event: CanonicalEvent): boolean =>
  event.kind === 'session.updated' && event.title !== undefined;

function trackKey(provider: ProviderId, path: string): string {
  return JSON.stringify([provider, path]);
}

/**
 * The located store a re-ingest job belongs to: the store itself, or the store its cursor key
 * names. Matched against the whole path first, since a store path may itself contain `#`.
 */
function jobStore(job: ReingestJob, paths: readonly string[]): string | undefined {
  return paths.find((path) => job.path === path) ?? paths.find((p) => storePathOf(job.path) === p);
}
