import {
  applyEvent,
  createInitialState,
  REDUCER_VERSION,
  type RunState,
  summarizeSession,
} from '@salidium/core';
import type { ProviderId, SemanticChange } from '@salidium/protocol';
import type { Logger } from '../logging/logger.ts';
import type { SalidiumStore, SessionNeedingReplay } from '../storage/salidiumStore.ts';
import { diskIsFull } from '../storage/writeFailure.ts';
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

export interface HistoryWarmupOptions {
  store: SalidiumStore;
  log: Logger;
  /** A session a coordinator holds is its own; the warm-up leaves it alone. */
  isLive: (sessionId: string) => boolean;
  /** Collection pause or maintenance: no work until it ends. */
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

const PAGE = 500;

/**
 * Brings stored sessions up to the current reducer in the background, so the first open of an
 * older session after an upgrade does not replay its whole log while the daemon waits.
 *
 * A reducer change invalidates every checkpoint, and the replay that follows ran on first open, on
 * the main thread, in one piece: a large session held the daemon for seconds, and hooks, the CLI
 * and stop all timed out behind it. This replays the same way an interface load does, newest
 * activity first, in slices that yield to the event loop, so no slice holds it for more than about
 * `sliceMs`. When a session is done it writes what that load would have written, the checkpoint,
 * the rewritten change log and the row the list shows, and drops the session's checkpoints from older reducers, in one
 * transaction. It never creates a coordinator, so it neither marks a session as loaded for
 * retention nor schedules an explanation.
 *
 * Progress is durable without a separate cursor: a session that has a checkpoint at the current
 * version is done, so after a restart the work continues with what remains. A session the person
 * opens meanwhile is replayed by that open, as before, and then counts as done. One whose replay
 * fails is left to its first open and not retried in this process. A full disk is no such failure:
 * the work waits until there is room.
 */
export class HistoryWarmup {
  private readonly opts: Required<
    Omit<HistoryWarmupOptions, 'yieldToLoop' | 'now' | 'reducerVersion'>
  > &
    Pick<HistoryWarmupOptions, 'yieldToLoop'> & { now: () => number; reducerVersion: string };
  private readonly failed = new Set<string>();
  private waiting: SessionNeedingReplay[] = [];
  private stopped = false;
  private running: Promise<void> | undefined;
  private total = 0;
  private remaining = 0;
  private diskWasFull = false;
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
    if (this.running) return;
    this.running = this.run().catch((error) => {
      this.opts.log.warn('session history update stopped', { err: String(error) });
    });
  }

  /** Counts what is to be done, so that it can be said while other work comes first. */
  count(): void {
    if (!this.running && this.opts.store.saveReplayedSession) this.refreshCounts();
  }

  /** Stops after the current slice. Nothing half-replayed is written. */
  async stop(): Promise<void> {
    this.stopped = true;
    await this.running;
  }

  /** Resolves when the work is done or stopped. For tests. */
  settled(): Promise<void> {
    return this.running ?? Promise.resolve();
  }

  /** Null when there is nothing to update. */
  progress(): HistoryWarmupProgress | null {
    if (this.finished || this.remaining === 0) return null;
    return {
      state: this.diskWasFull || this.opts.isPaused() ? 'paused' : 'running',
      updated: Math.max(0, this.total - this.remaining),
      total: this.total,
      reducerVersion: this.opts.reducerVersion,
    };
  }

  private async run(): Promise<void> {
    const { store, reducerVersion } = this.opts;
    if (!store.sessionsNeedingReplay || !store.saveReplayedSession) return;
    this.refreshCounts();
    if (this.remaining > 0)
      this.opts.log.info('updating session history for a new reducer', {
        reducerVersion,
        sessions: this.remaining,
        total: this.total,
      });
    let sessions = 0;
    while (!this.stopped) {
      if (this.opts.isPaused()) {
        await this.rest(this.opts.pausePollMs);
        continue;
      }
      this.diskWasFull = false;
      const next = this.next();
      // Nothing left but sessions a coordinator holds, which write their own checkpoints, and
      // ones that failed here, which their first open will replay as before.
      if (!next) break;
      try {
        await this.warm(next);
      } catch (error) {
        this.failed.add(next.sessionId);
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
    this.finished = true;
    if (!this.stopped) this.opts.log.info('session history is up to date', { reducerVersion });
  }

  /** Asks for many at once, because the search walks past every session that is done. */
  private next(): SessionNeedingReplay | undefined {
    const isOurs = ({ sessionId }: SessionNeedingReplay) =>
      !this.failed.has(sessionId) && !this.opts.isLive(sessionId);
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
      if (!diskIsFull(error)) throw error;
      this.total = Math.max(this.total, this.remaining);
    }
  }

  private rest(ms: number): Promise<void> {
    return rest(ms, this.opts.pausePollMs, () => this.stopped);
  }

  /** Replays one session in slices, then stores it unless it went live or the work stopped. */
  private async warm(session: SessionNeedingReplay): Promise<void> {
    const { store, sliceEvents, sliceMs, now } = this.opts;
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
      while (inSlice < sliceEvents && now() - sliceStart < sliceMs) {
        const latest = store.latestSeq(session.sessionId);
        const page = store.eventsAfter(
          session.sessionId,
          cursor,
          latest,
          Math.min(PAGE, sliceEvents - inSlice),
        );
        if (page.length === 0) {
          reachedEnd = true;
          break;
        }
        for (const event of page) {
          const derived = applyEvent(state, event);
          if (derived.length) changes.push(...derived);
        }
        cursor = page[page.length - 1]?.seq ?? cursor;
        inSlice += page.length;
      }
      if (reachedEnd) break;
      await this.yieldToLoop();
      // Checked after every slice: a session someone opened, or work told to stop, is not ours.
      if (this.stopped || this.opts.isPaused() || this.opts.isLive(session.sessionId)) return;
    }
    while (!this.save(session, state, changes)) {
      this.diskWasFull = true;
      await this.rest(this.opts.fullPollMs);
      if (this.stopped) return;
    }
  }

  /**
   * Stores what was replayed, unless the session is no longer ours. False when the disk is full.
   * Written in the same turn of the event loop as the checks, so no event or load can come between.
   */
  private save(session: SessionNeedingReplay, state: RunState, changes: SemanticChange[]): boolean {
    const { store, reducerVersion, now } = this.opts;
    if (this.opts.isLive(session.sessionId)) return true;
    // Grew; the next pass redoes it.
    if (store.latestSeq(session.sessionId) !== state.latestSeq) return true;
    if (state.latestSeq < 0) {
      // A row without its events, from a damaged store. Nothing can be written that ends its turn here.
      this.failed.add(session.sessionId);
      return true;
    }
    // The list reads this row, so it has to say what the page of the session says.
    const summary = summarizeSession(state, now());
    summary.explanationStatus = explanationIsCurrent(state.latestSeq, state.explained?.basedOnSeq)
      ? 'generated'
      : store.getSession(session.sessionId)?.explanationStatus;
    try {
      store.saveReplayedSession?.(summary, reducerVersion, state, changes);
      return true;
    } catch (error) {
      if (!diskIsFull(error)) throw error;
      return false;
    }
  }

  private yieldToLoop(): Promise<void> {
    return this.opts.yieldToLoop
      ? this.opts.yieldToLoop()
      : new Promise((resolve) => setImmediate(resolve));
  }
}
