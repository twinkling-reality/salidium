import { REDUCER_VERSION, type RunState } from '@salidium/core';
import type { Logger } from '../logging/logger.ts';
import type { SalidiumStore } from '../storage/salidiumStore.ts';
import type { SessionRegistry } from './sessionRegistry.ts';

/** What Palate and Noru left in recorded sessions. */
export interface RecordedChecks {
  designChecks: number;
  visualCaptures: number;
}

export interface RecentChecksOptions {
  registry: SessionRegistry;
  store: SalidiumStore;
  log: Logger;
  /** Maintenance: nothing is read until it ends. */
  isPaused?: () => boolean;
  clock?: () => number;
}

/** Of so many sessions, the newest first. */
const SESSIONS = 32;
/** A long session takes a second to read, so the next one waits several times as long. */
const REST_TIMES = 4;
const REST_MS = 250;

/**
 * Counts what other tools checked in the newest sessions, for the status.
 *
 * The menu bar asks for the status every few seconds and gives up after two. So the answer never
 * waits for a session: it is made of what was counted before, and what is missing is counted behind
 * it, one session at a time. A session that the present reducer has not read yet is left to
 * `HistoryWarmup`, because reading it here would replay all of its entries in one piece.
 */
export class RecentChecks {
  private readonly registry: SessionRegistry;
  private readonly store: SalidiumStore;
  private readonly log: Logger;
  private readonly isPaused: () => boolean;
  private readonly clock: () => number;
  /** Without `checks` when the session could not be read as it is. */
  private known = new Map<string, { seq: number; checks?: RecordedChecks }>();
  private timer: NodeJS.Timeout | undefined;
  private closed = false;

  constructor({ registry, store, log, isPaused, clock }: RecentChecksOptions) {
    this.registry = registry;
    this.store = store;
    this.log = log;
    this.isPaused = isPaused ?? (() => false);
    this.clock = clock ?? (() => performance.now());
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
  }

  /** Nothing while a session is not counted, because a part of them would read as all. */
  counts(): RecordedChecks | undefined {
    const sum: RecordedChecks = { designChecks: 0, visualCaptures: 0 };
    const known: typeof this.known = new Map();
    let isWhole = true;
    for (const id of this.recent()) {
      const own = this.knownOf(id);
      if (own) known.set(id, own);
      if (own?.checks) {
        sum.designChecks += own.checks.designChecks;
        sum.visualCaptures += own.checks.visualCaptures;
      } else isWhole = false;
    }
    this.known = known;
    if (isWhole) return sum;
    this.countLater(0);
    return undefined;
  }

  private recent(): string[] {
    return this.registry
      .listSessions(SESSIONS)
      .slice(0, SESSIONS)
      .map(({ id }) => id);
  }

  /** What is known of a session without reading it. */
  private knownOf(id: string): { seq: number; checks?: RecordedChecks } | undefined {
    const live = this.registry.peek(id)?.state;
    if (live) return { seq: live.latestSeq, checks: checksOf(live) };
    const own = this.known.get(id);
    return own?.seq === this.store.latestSeq(id) ? own : undefined;
  }

  private countLater(ms: number): void {
    if (this.closed || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      const cost = this.countNext();
      if (cost !== undefined) this.countLater(Math.max(REST_MS, REST_TIMES * cost));
    }, ms);
    this.timer.unref?.();
  }

  /** How long it took. Nothing when no session is left that can be counted now. */
  private countNext(): number | undefined {
    if (this.isPaused()) return undefined;
    const began = this.clock();
    let id: string | undefined;
    try {
      id = this.recent().find(
        (one) => !this.knownOf(one) && this.registry.pages.isRead(one, REDUCER_VERSION),
      );
      const state = id && this.registry.readSession(id, { keep: false })?.state;
      if (!id || !state) return undefined;
      this.known.set(id, { seq: state.latestSeq, checks: checksOf(state) });
    } catch (error) {
      if (!id) return undefined;
      // Asked again when the session goes on. Until then the status says that it does not know.
      this.log.warn('the checks of a session were not counted', {
        sessionId: id,
        err: String(error),
      });
      this.known.set(id, { seq: this.store.latestSeq(id) });
    }
    return this.clock() - began;
  }
}

function checksOf(state: RunState): RecordedChecks {
  const checks: RecordedChecks = { designChecks: 0, visualCaptures: 0 };
  for (const { runner, command, visualObservation, method } of state.verifications) {
    if (runner === 'noru' || command.startsWith('noru:') || visualObservation !== undefined)
      checks.visualCaptures += 1;
    else if (method === 'design') checks.designChecks += 1;
  }
  return checks;
}
