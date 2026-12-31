import {
  applyEvent,
  createInitialState,
  REDUCER_VERSION,
  type RunState,
  summarizeSession,
} from '@salidium/core';
import { type ProviderId, ROW_VERSION, type SemanticChange } from '@salidium/protocol';
import type { Logger } from '../logging/logger.ts';
import type { SalidiumStore, SessionNeedingReplay } from '../storage/salidiumStore.ts';
import { diskIsFull, storeIsLocked } from '../storage/writeFailure.ts';
import { FULL_DISK_POLL_MS, rest } from './rest.ts';
import { explanationIsCurrent } from './sessionCoordinator.ts';

/** Where the warm-up stands, for status and the operations contract. */
export interface HistoryWarmupProgress {
  state: 'running' | 'paused';
  /** Sessions brought up to the current reducer since it first asked, across restarts. */
  updated: number;
  total: number;
  reducerVersion: string;
}

/** What is made out of the state of a session and stored beside it. Without `make` it is not. */
export interface Derived {
  make?: (state: RunState) => void;
  /** Has it made for a session that a coordinator holds, which is not read here. */
  makeLive?: (sessionId: string) => void;
  /** Drops a few that other rules made. True when none is left. */
  dropOther?: () => boolean;
}
const DERIVED = ['row', 'words'] as const;

export interface HistoryWarmupOptions {
  store: SalidiumStore;
  log: Logger;
  /** A session a coordinator holds is its own; the warm-up leaves it alone. */
  isLive: (sessionId: string) => boolean;
  /** The row of the list. */
  row?: Derived;
  /** What the search looks through. */
  words?: Derived;
  /** The record of a session cannot be read. */
  onUnreadable?: (sessionId: string) => void;
  /** Nothing at all may be written now, not even for somebody who waits. */
  isClosed?: () => boolean;
  /** Maintenance, or the first reading after the start: no work until it ends. */
  isPaused: () => boolean;
  /** Events replayed between yields to the event loop, and the time one slice may take. */
  sliceEvents?: number;
  sliceMs?: number;
  /** How many sessions one search asks for. */
  sessionsAtOnce?: number;
  /** Lets the event loop run between slices. A test can count or delay it. */
  yieldToLoop?: () => Promise<void>;
  /** How long to wait while paused before looking again. */
  pausePollMs?: number;
  /** How long to wait before a full disk is asked again. */
  fullPollMs?: number;
  now?: () => number;
  reducerVersion?: string;
}

const PAGE = 200;
/** The sessions of so many days come first, for so long at most. */
const RECENT_DAYS = 14;
const RECENT_MS = 60_000;
/** A session that goes on, or is cleaned, while it is read is begun again so many times. */
const MAX_TRIES = 3;

/**
 * Brings stored sessions up to the current reducer in the background, so the first open of an
 * older session after an upgrade does not replay its whole log while the daemon waits.
 *
 * A reducer change invalidates every checkpoint, and the replay that follows ran on first open, on
 * the main thread, in one piece: a large session held the daemon for seconds, and hooks, the CLI
 * and stop all timed out behind it. This replays the same way an interface load does, newest
 * activity first, in slices that yield to the event loop, so no slice holds it for more than about
 * `sliceMs`. When a session is done it writes what that load would have written, the checkpoint,
 * the rewritten change log and the row the list shows, and drops the session's checkpoints from
 * older reducers, in one transaction. It never creates a coordinator, so it neither marks a session
 * as loaded for retention nor schedules an explanation.
 *
 * Progress is durable without a separate cursor: a session that has a checkpoint at the current
 * version is done, so after a restart the work continues with what remains. A session the person
 * opens meanwhile is replayed at once by `bringUp`, in the same slices, and then counts as done. One
 * whose replay fails is left to its first open and not retried in this process. A full disk is no such
 * failure, and neither is another program that holds the store: the work waits until it can go on.
 */
export class HistoryWarmup {
  private readonly opts: Required<
    Omit<
      HistoryWarmupOptions,
      'yieldToLoop' | 'row' | 'words' | 'onUnreadable' | 'isClosed' | 'now' | 'reducerVersion'
    >
  > &
    Pick<HistoryWarmupOptions, 'yieldToLoop' | 'row' | 'words' | 'onUnreadable' | 'isClosed'> & {
      now: () => number;
      reducerVersion: string;
    };
  private readonly failed = new Set<string>();
  /** Each session gets one row in each run, and its words once. Work that comes later brings others. */
  private readonly done = { row: new Set<string>(), words: new Set<string>() };
  private waiting: SessionNeedingReplay[] = [];
  /** Sessions that somebody waits for, and those of them whose texts were changed meanwhile. */
  private readonly asked = new Map<string, Promise<void>>();
  private readonly outdated = new Set<string>();
  private stopped = false;
  private running: Promise<void> | undefined;
  private total = 0;
  private remaining = 0;
  private isWaiting = false;
  private finished = false;

  constructor(options: HistoryWarmupOptions) {
    this.opts = {
      sliceEvents: 2000,
      sliceMs: 150,
      sessionsAtOnce: 500,
      pausePollMs: 1000,
      fullPollMs: FULL_DISK_POLL_MS,
      now: Date.now,
      reducerVersion: REDUCER_VERSION,
      ...options,
    };
  }

  start(): void {
    void this.afterwards(() => this.run());
  }

  /**
   * Begins with the sessions of the last days, the newest first, so that the list has something to
   * say while other work goes over the whole store. Resolves after a minute of work at most.
   */
  startRecent(): Promise<void> {
    return this.afterwards(() => {
      const since = new Date(this.opts.now() - RECENT_DAYS * 24 * 60 * 60_000).toISOString();
      return this.run({ since, forMs: RECENT_MS });
    });
  }

  private afterwards(work: () => Promise<void>): Promise<void> {
    this.running = (this.running ?? Promise.resolve()).then(work).catch((error) => {
      this.opts.log.warn('session history update stopped', { err: String(error) });
    });
    return this.running;
  }

  /** Counts what is to be done, so that it can be said while other work comes first. */
  count(): void {
    if (!this.running && this.opts.store.saveReplayedSession) this.refreshCounts();
  }

  /** Stops after the current slice. Nothing half-replayed is written. */
  async stop(): Promise<void> {
    this.stopped = true;
    await this.running;
    await Promise.all(this.asked.values());
  }

  /**
   * Brings one session up to date before its turn, for somebody who waits for it. In one piece a
   * long session holds everything else in the daemon for a minute. Resolves also when it could not
   * be brought up to date, and whoever reads it then replays it and learns why. Rejects when
   * Salidium stops, because that must not wait for such a reading.
   */
  async bringUp(sessionId: string): Promise<void> {
    let work = this.asked.get(sessionId);
    if (!work) {
      work = this.bring(sessionId)
        .catch((error) => {
          this.opts.log.warn('a session was not brought up to date for its reader', {
            sessionId,
            err: String(error),
          });
        })
        .finally(() => {
          this.asked.delete(sessionId);
          this.outdated.delete(sessionId);
          // It can be in the list of the background work, which would read it once more.
          this.waiting = this.waiting.filter((one) => one.sessionId !== sessionId);
        });
      this.asked.set(sessionId, work);
    }
    await work;
    if (this.stopped) throw new Error('Salidium is stopping.');
  }

  /** Whether somebody waits for a session. Work in the background leaves the time to that. */
  isAsked(): boolean {
    return this.asked.size > 0;
  }

  private hasToWait(): boolean {
    return this.opts.isPaused() || this.isAsked();
  }

  /** The texts of a session were changed, so what is read of it now is begun again. */
  outdate(sessionId: string): void {
    if (this.asked.has(sessionId)) this.outdated.add(sessionId);
  }

  private async bring(sessionId: string): Promise<void> {
    const { store, reducerVersion, isLive } = this.opts;
    if (!store.saveReplayedSession) return;
    for (let tries = 0; tries < MAX_TRIES && !this.stopped; tries++) {
      // Read now, a long session would hold everything else, so its reader waits for the store too.
      while (this.opts.isClosed?.() && !this.stopped) await this.rest(this.opts.pausePollMs);
      if (this.stopped || isLive(sessionId)) return;
      if (store.pages.isRead(sessionId, reducerVersion)) return;
      const stored = store.getSession(sessionId);
      if (!stored) return;
      this.outdated.delete(sessionId);
      const { provider, providerSessionId, cwd } = stored;
      const latestSeq = store.latestSeq(sessionId);
      await this.warm({ sessionId, provider, providerSessionId, cwd, latestSeq }, true);
    }
  }

  /** Resolves when the work is done or stopped. For tests. */
  settled(): Promise<void> {
    return this.running ?? Promise.resolve();
  }

  /** Null when there is nothing to update. */
  progress(): HistoryWarmupProgress | null {
    if (this.finished || this.remaining === 0) return null;
    return {
      state: this.isWaiting || this.opts.isPaused() ? 'paused' : 'running',
      updated: Math.max(0, this.total - this.remaining),
      total: this.total,
      reducerVersion: this.opts.reducerVersion,
    };
  }

  private async run(part?: { since: string; forMs: number }): Promise<void> {
    const { store, reducerVersion, now } = this.opts;
    if (!store.sessionsNeedingReplay || !store.saveReplayedSession) return;
    // The cleaning comes after the last days, and drops what was made of the sessions it changes.
    if (!part) for (const kind of DERIVED) this.done[kind].clear();
    this.refreshCounts();
    if (this.remaining > 0 && !part)
      this.opts.log.info('updating session history for a new reducer', {
        reducerVersion,
        sessions: this.remaining,
        total: this.total,
      });
    await this.dropOther();
    let sessions = 0;
    let until: number | undefined;
    const isOver = () => {
      if (part) until ??= now() + part.forMs;
      return until !== undefined && now() >= until;
    };
    while (!this.stopped) {
      if (this.hasToWait()) {
        await this.rest(this.opts.pausePollMs);
        continue;
      }
      this.isWaiting = false;
      if (isOver()) break;
      const next = this.next();
      // Nothing left but sessions a coordinator holds, which write their own checkpoints, and
      // ones that failed here, which their first open will replay as before.
      if (!next) break;
      if (part && (store.getSession(next.sessionId)?.lastEventAt ?? '') < part.since) {
        this.waiting.unshift(next);
        break;
      }
      try {
        const state = await this.warm(next);
        for (const kind of state ? DERIVED : []) {
          await this.yieldToLoop();
          this.make(kind, next.sessionId, () => state);
        }
      } catch (error) {
        this.cannotRead(next.sessionId);
        this.opts.log.warn('session history update skipped a session', {
          sessionId: next.sessionId,
          err: String(error),
        });
      }
      // Counting reads the whole list, so the longer it is, the more sessions are done in between.
      sessions += 1;
      const inBetween = Math.max(50, Math.ceil(this.total / 100));
      if (this.remaining <= 50 || sessions % inBetween === 0) this.refreshCounts();
      else this.remaining -= 1;
      // Between sessions too: thousands of small ones would otherwise run back to back.
      await this.yieldToLoop();
    }
    for (const kind of DERIVED) await this.makeAll(kind, isOver, part?.since);
    if (part) return;
    this.finished = true;
    if (!this.stopped) this.opts.log.info('session history is up to date', { reducerVersion });
  }

  /** Comes first and whole, because none is written before the last one of the others is dropped. */
  private async dropOther(): Promise<void> {
    const { words, pausePollMs, log } = this.opts;
    while (words?.dropOther && !this.stopped) {
      let wait = this.hasToWait() ? pausePollMs : undefined;
      try {
        if (!wait && words.dropOther()) return;
      } catch (error) {
        wait = this.waitAfter(error);
        if (!wait) {
          log.warn('the words that other rules made were not dropped', { err: String(error) });
          return;
        }
        this.isWaiting = true;
      }
      if (wait) await this.rest(wait);
      else await this.yieldToLoop();
    }
  }

  /** For sessions that are up to date and have none, or one of another version. */
  private async makeAll(
    kind: keyof typeof this.done,
    isOver: () => boolean,
    since?: string,
  ): Promise<void> {
    const { store, reducerVersion, pausePollMs, sessionsAtOnce } = this.opts;
    if (!this.opts[kind]) return;
    const done = this.done[kind];
    let ids: string[] = [];
    for (let limit = sessionsAtOnce; !this.stopped; ) {
      if (this.hasToWait()) {
        await this.rest(pausePollMs);
        continue;
      }
      if (isOver()) return;
      const id = ids.shift();
      if (id !== undefined) {
        if (done.has(id)) continue;
        const wait = this.make(kind, id, () => this.storedState(id));
        if (wait) await this.rest(wait);
        else await this.yieldToLoop();
        continue;
      }
      const found =
        kind === 'row'
          ? store.pages.withoutRow(ROW_VERSION, reducerVersion, limit, since)
          : store.pages.withoutWords(reducerVersion, limit, since);
      ids = found.filter((one) => !done.has(one));
      if (ids.length) continue;
      if (found.length < limit) return;
      limit *= 4;
    }
  }

  /** Gives the time to wait when the store takes no writes now. It is then still to be made. */
  private make(
    kind: keyof typeof this.done,
    sessionId: string,
    stateOf: () => RunState | undefined,
  ): number | undefined {
    const { [kind]: derived, isLive, log } = this.opts;
    if (!derived) return undefined;
    const done = this.done[kind];
    done.add(sessionId);
    try {
      if (isLive(sessionId)) {
        derived.makeLive?.(sessionId);
        return undefined;
      }
      const state = stateOf();
      if (state) derived.make?.(state);
    } catch (error) {
      const wait = this.waitAfter(error);
      if (wait) {
        done.delete(sessionId);
        return wait;
      }
      this.cannotRead(sessionId);
      log.warn('the row or the words of a session were not made', {
        sessionId,
        kind,
        err: String(error),
      });
    }
    return undefined;
  }

  /** So long until a write is tried again. Nothing for a failure that does not pass by itself. */
  private waitAfter(error: unknown): number | undefined {
    if (diskIsFull(error)) return this.opts.fullPollMs;
    return storeIsLocked(error) ? this.opts.pausePollMs : undefined;
  }

  /** As the checkpoint holds it. Only what came after that is read, which is as a rule nothing. */
  private storedState(sessionId: string): RunState | undefined {
    const { store, reducerVersion } = this.opts;
    const checkpoint = store.latestCheckpoint(sessionId, reducerVersion);
    if (!checkpoint) return undefined;
    const { state, seq } = checkpoint;
    if (seq < store.latestSeq(sessionId))
      for (const event of store.eventsAfter(sessionId, seq)) applyEvent(state, event);
    return state;
  }

  private cannotRead(sessionId: string): void {
    this.failed.add(sessionId);
    this.opts.onUnreadable?.(sessionId);
  }

  /** Asks for many at once, because the search walks past every session that is done. */
  private next(): SessionNeedingReplay | undefined {
    const isOurs = ({ sessionId }: SessionNeedingReplay) =>
      !this.failed.has(sessionId) && !this.asked.has(sessionId) && !this.opts.isLive(sessionId);
    this.waiting = this.waiting.filter(isOurs);
    for (let limit = this.opts.sessionsAtOnce; this.waiting.length === 0; limit *= 4) {
      const found = this.opts.store.sessionsNeedingReplay?.(this.opts.reducerVersion, limit) ?? [];
      this.waiting = found.filter(isOurs);
      if (found.length < limit) break;
    }
    return this.waiting.shift();
  }

  private refreshCounts(): void {
    const { store, reducerVersion } = this.opts;
    this.remaining = store.countSessionsNeedingReplay?.(reducerVersion) ?? 0;
    try {
      this.total = store.replayTotal?.(reducerVersion, this.remaining) ?? this.remaining;
    } catch (error) {
      if (!this.waitAfter(error)) throw error;
      this.total = Math.max(this.total, this.remaining);
    }
  }

  private rest(ms: number): Promise<void> {
    return rest(ms, this.opts.pausePollMs, () => this.stopped);
  }

  /**
   * Replays one session in slices, then stores it unless it went live or the work stopped. Gives
   * the state that was stored.
   */
  private async warm(
    session: SessionNeedingReplay,
    isAsked = false,
  ): Promise<RunState | undefined> {
    const { store, sliceEvents, sliceMs, now } = this.opts;
    // Checked after every slice: a session someone opened, or work told to stop, is not ours.
    const isOver = () =>
      this.stopped ||
      (isAsked ? this.outdated.has(session.sessionId) : this.opts.isPaused()) ||
      this.opts.isClosed?.() === true ||
      this.opts.isLive(session.sessionId);
    const state: RunState = createInitialState({
      sessionId: session.sessionId,
      provider: session.provider as ProviderId,
      providerSessionId: session.providerSessionId,
      cwd: session.cwd,
    });
    const changes: SemanticChange[] = [];
    let cursor = -1;
    for (;;) {
      let inSlice = 0;
      const sliceStart = now();
      let reachedEnd = false;
      let waited = false;
      while (inSlice < sliceEvents && now() - sliceStart < sliceMs) {
        let latest: number;
        let page: ReturnType<typeof store.eventsAfter>;
        try {
          latest = store.latestSeq(session.sessionId);
          page = store.eventsAfter(
            session.sessionId,
            cursor,
            latest,
            Math.min(PAGE, sliceEvents - inSlice),
          );
        } catch (error) {
          const wait = this.waitAfter(error);
          if (!wait) throw error;
          this.isWaiting = true;
          await this.rest(wait);
          this.isWaiting = false;
          if (isOver()) return undefined;
          waited = true;
          break;
        }
        if (page.length === 0) {
          reachedEnd = true;
          break;
        }
        for (const event of page) {
          const derived = applyEvent(state, event);
          if (derived.length) changes.push(...derived);
          cursor = event.seq;
          inSlice += 1;
          // One command can take as long as hundreds of others. What is left of the page is read again.
          if (now() - sliceStart >= sliceMs) break;
        }
      }
      if (reachedEnd) break;
      if (waited) continue;
      await this.yieldToLoop();
      if (!isAsked && this.isAsked()) {
        while (this.isAsked() && !this.stopped) await this.rest(this.opts.pausePollMs);
        // It can have been this session that somebody waited for.
        if (store.pages.isRead(session.sessionId, this.opts.reducerVersion)) return undefined;
      }
      if (isOver()) return undefined;
    }
    for (;;) {
      const saved = this.save(session, state, changes, isAsked);
      if (typeof saved !== 'number') return saved === 'saved' ? state : undefined;
      this.isWaiting = true;
      await this.rest(saved);
      this.isWaiting = false;
      if (this.stopped) return undefined;
    }
  }

  /**
   * Stores what was replayed, unless the session is no longer ours. Gives the time to wait when the
   * store takes no writes now. Written in the same turn of the event loop as the checks, so no event
   * or load can come between.
   */
  private save(
    session: SessionNeedingReplay,
    state: RunState,
    changes: SemanticChange[],
    isAsked: boolean,
  ): 'saved' | 'left' | number {
    const { store, reducerVersion, now } = this.opts;
    if (this.opts.isLive(session.sessionId)) return 'left';
    if (this.outdated.has(session.sessionId)) return 'left';
    try {
      // Grew; the next pass redoes it.
      if (store.latestSeq(session.sessionId) !== state.latestSeq) return 'left';
      if (state.latestSeq < 0) {
        // A row without its events, from a damaged store. Nothing can be written that ends its turn here.
        this.cannotRead(session.sessionId);
        return 'left';
      }
      // The list reads this row, so it has to say what the page of the session says.
      const summary = summarizeSession(state, now());
      summary.explanationStatus = explanationIsCurrent(state.latestSeq, state.explained?.basedOnSeq)
        ? 'generated'
        : store.getSession(session.sessionId)?.explanationStatus;
      store.saveReplayedSession?.(summary, reducerVersion, state, changes);
      return 'saved';
    } catch (error) {
      const wait = this.waitAfter(error);
      // A full disk can stay full, and nobody waits for that to read a session.
      if (!wait || (isAsked && diskIsFull(error))) throw error;
      return wait;
    }
  }

  private yieldToLoop(): Promise<void> {
    return this.opts.yieldToLoop
      ? this.opts.yieldToLoop()
      : new Promise((resolve) => setImmediate(resolve));
  }
}
