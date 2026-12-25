import { type RunState, WORKING_STALE_MS } from '@salidium/core';
import type { SessionSummary } from '@salidium/protocol';
import { storeIsLocked, writeFailure } from '../storage/writeFailure.ts';
import { isUserSession, type SessionRegistry } from './sessionRegistry.ts';
import { sessionWords, WORDS_VERSION } from './sessionWords.ts';

/** Between two writings of the words of one session, which can be 60 KB. */
const BETWEEN_MS = 60_000;

/** When the words of a session are written next. */
interface Due {
  at: number;
  timer?: NodeJS.Timeout | undefined;
  /** A request has ended, and its words are not written yet. */
  hasEnded?: boolean;
  /** Not before this time. */
  next: number;
}

/**
 * Keeps the words that the search looks through, for the sessions in which something happens.
 *
 * They are written at the end of a request or of a session, for entries that come after that, and
 * when an agent falls silent without having said that it ended. So one session writes them once a
 * minute at most, and never while its agent works on a long request. Until then it is found by its
 * earlier words. What a stop leaves unwritten is made at the next start, see `HistoryWarmup`.
 */
export class WordKeeper {
  private readonly registry: SessionRegistry;
  private readonly clock: () => number;
  private readonly due = new Map<string, Due>();
  private readonly unsubscribe: Array<() => void>;

  constructor(registry: SessionRegistry, clock: () => number = () => performance.now()) {
    this.registry = registry;
    this.clock = clock;
    registry.pages.expectWords(WORDS_VERSION);
    this.unsubscribe = [
      registry.subscribeSummaries((summary) => this.heard(summary)),
      registry.subscribeRemovals((id) => {
        clearTimeout(this.due.get(id)?.timer);
        this.due.delete(id);
      }),
    ];
  }

  close(): void {
    for (const end of this.unsubscribe.splice(0)) end();
    for (const { timer } of this.due.values()) clearTimeout(timer);
    this.due.clear();
  }

  /** Drops a few of those that other rules made. True when none is left. */
  dropOther(): boolean {
    return this.registry.pages.dropOtherWords();
  }

  /** Of a session that is in memory and has none. */
  writeLater(sessionId: string): void {
    const summary = this.registry.summaryOf(sessionId);
    if (summary) this.heard(summary);
  }

  /** False when the last entries of the session are not in the store yet, and so its words neither. */
  write(state: RunState): boolean {
    const { sessionId } = state;
    if (!this.registry.flush(sessionId)) return false;
    this.registry.pages.writeWords(sessionId, sessionWords(state));
    return true;
  }

  private heard(summary: SessionSummary): void {
    if (!isUserSession(summary)) return;
    const { id, status } = summary;
    const own = this.due.get(id) ?? { at: 0, next: Number.NEGATIVE_INFINITY };
    this.due.set(id, own);
    // The next request does not put off the words of the one before it.
    if (own.hasEnded) return;
    if (status === 'working') {
      own.at = this.clock() + WORKING_STALE_MS;
      if (!own.timer) this.wake(id, own);
      return;
    }
    own.hasEnded = true;
    own.at = Math.max(this.clock(), own.next);
    this.wake(id, own);
  }

  /** Goes on waiting when the agent said something meanwhile, so that not each entry sets a clock. */
  private wake(sessionId: string, own: Due): void {
    clearTimeout(own.timer);
    own.timer = setTimeout(
      () => {
        if (this.clock() < own.at) return this.wake(sessionId, own);
        own.timer = undefined;
        own.next = this.clock() + BETWEEN_MS;
        own.hasEnded = !this.isWritten(sessionId);
        if (!own.hasEnded) return;
        own.at = own.next;
        this.wake(sessionId, own);
      },
      Math.max(0, own.at - this.clock()),
    );
    own.timer.unref?.();
  }

  /** False when the store takes no writes now. A record that cannot be read is not tried again. */
  private isWritten(sessionId: string): boolean {
    try {
      const state = this.registry.readSession(sessionId, { keep: false })?.state;
      // Not each message about a session comes with an entry.
      if (!state || this.registry.pages.words(sessionId)?.seq === state.latestSeq) return true;
      return this.write(state);
    } catch (error) {
      return !writeFailure(error) && !storeIsLocked(error);
    }
  }
}
