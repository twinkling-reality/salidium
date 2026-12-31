import type { HookedCall } from '@salidium/adapter-kit';
import {
  cloneState,
  createInitialState,
  effectiveStatus,
  isOwnSummary,
  KnownValues,
  REDUCER_VERSION,
  type RunState,
  replayEvents,
  storedNames,
  summarizeSession,
} from '@salidium/core';
import {
  type CanonicalEvent,
  type ExplainerCadence,
  type ExplainerUsage,
  type ProviderId,
  parseSessionId,
  type SemanticChange,
  type SessionList,
  type SessionSnapshot,
  type SessionSummary,
  type StorageDeletionPreview,
  type StorageDeletionScope,
  type StoredEvent,
} from '@salidium/protocol';
import type { ExplanationAttempt } from '../enrich/explainer.ts';
import { hostedExplanationRefused } from '../enrich/explainerBackends.ts';
import type { PausedInterval } from '../ingest/collectionState.ts';
import { storePathOf } from '../ingest/storeCursors.ts';
import type { PageTables } from '../storage/pageTables.ts';
import type {
  AppliedStorageDeletion,
  KnownSession,
  RetentionDays,
  RetentionPreview,
  SalidiumStore,
  SessionTombstone,
} from '../storage/salidiumStore.ts';
import { inDatabaseUsedSince } from '../storage/unreadWork.ts';
import { type WriteFailure, writeFailure } from '../storage/writeFailure.ts';
import type { SearchedStore } from './findSessions.ts';
import { teacherOf } from './secretTeacher.ts';
import {
  type CoordinatorListener,
  explanationIsCurrent,
  SessionCoordinator,
  type StoredExplainerChoice,
} from './sessionCoordinator.ts';

export const knownOf = (summary: SessionSummary): Omit<KnownSession, 'at'> => ({
  id: summary.id,
  providerSessionId: summary.providerSessionId,
  title: summary.title ?? null,
  titleSource: summary.titleSource ?? null,
  mainRoot: summary.worktree?.mainRoot ?? null,
  repoRoot: summary.repoRoot ?? null,
  cwd: summary.cwd ?? null,
  lastEventAt: summary.lastEventAt ?? null,
  latestSeq: summary.latestSeq,
});

/** States replayed for side-effect-free reads, most recently used last. */
const READ_CACHE_SESSIONS = 8;

export type EventSubscriber = (events: StoredEvent[], changes: SemanticChange[]) => void;
export type SummarySubscriber = (summary: SessionSummary) => void;
export type RemovalSubscriber = (sessionId: string) => void;

/**
 * Holds live coordinators for sessions and fans events out to subscribers. Sessions are loaded
 * from the store on first access (checkpoint + tail) and evicted when idle for a long time.
 */
/**
 * Salidium's own enrichment calls are real agent sessions and appear in the transcript like any
 * other. The title check covers a summary persisted before its first turn arrived, when the flag
 * is not set yet. Every path that emits a summary must use this: the list and the stream both.
 */
export function isUserSession(s: SessionSummary): boolean {
  return !isOwnSummary(s);
}

/** Last activity first, which is the order every session surface presents. */
function byRecency(a: SessionSummary, b: SessionSummary): number {
  return (b.lastEventAt ?? b.startedAt ?? '').localeCompare(a.lastEventAt ?? a.startedAt ?? '');
}

/** Whether an event shows that somebody is working, and not only that a title or a row changed. */
function isWork(event: CanonicalEvent): boolean {
  return !['session.started', 'session.updated', 'session.ended', 'ingest.warning'].includes(
    event.kind,
  );
}

/**
 * Whether an event shows that somebody asked, answered or did something. A terminal that is closed or
 * opened again, a session that is made shorter and a reminder that it waits do not.
 */
function goesOn(event: StoredEvent): boolean {
  if (event.source?.channel === 'salidium' || event.kind === 'compaction') return false;
  if (event.kind === 'notification') return event.notificationType !== 'idle_prompt';
  return isWork(event);
}

const DAY_MS = 24 * 60 * 60_000;
const MAX_HELD_RESULTS = 200;
/** Of so many sessions the hidden values are known, those that were loaded last. */
const MAX_KNOWN_SESSIONS = 500;

/** The call that an event belongs to. The id of a plan says which call set it. */
function callOf(event: CanonicalEvent): string | undefined {
  if (event.kind === 'plan.updated') return /#plan:(.+?)(?::\d{1,3})?$/.exec(event.id)?.[1];
  return 'callId' in event ? event.callId : undefined;
}

const isResult = ({ kind }: CanonicalEvent) => kind === 'tool.completed' || kind === 'tool.failed';

/** Hooks and requests are answered after each of these. */
const ERASE_SLICE_MS = 40;

export class SessionRegistry {
  private readonly store: SalidiumStore;
  private readonly live = new Map<string, SessionCoordinator>();
  private readonly lastTouched = new Map<string, number>();
  private readonly eventSubscribers = new Map<string, Set<EventSubscriber>>();
  private readonly summarySubscribers = new Set<SummarySubscriber>();
  private readonly announcementSubscribers = new Set<SummarySubscriber>();
  private readonly removalSubscribers = new Set<RemovalSubscriber>();
  private readonly pauseSubscribers = new Set<() => void>();
  private readonly allSubscribers = new Set<(sessionId: string, events: StoredEvent[]) => void>();
  private readonly listener: CoordinatorListener;
  private evictTimer: NodeJS.Timeout | undefined;
  /** Called when a coordinator fails to persist a batch (it will retry with backoff). */
  onPersistError: ((sessionId: string, err: unknown) => void) | undefined;
  /** Called once for each forgotten session in which the agent goes on working, unrecorded. */
  onForgottenActivity: ((sessionId: string, since: string) => void) | undefined;
  /**
   * Called after sessions were removed, for what is kept about them outside the store. Returns what
   * could not be removed there.
   */
  onRemoved: ((removed: readonly string[] | 'all') => readonly string[]) | undefined;
  /** Whether all work in a provider's database is read. Nobody reads one until this is set. */
  hasReadDatabase: (path: string) => boolean = () => false;
  /** Sessions whose record could not be read again after an update. */
  private readonly unreadable = new Set<string>();
  /** Those that nobody reads again in this run. They wait for nothing, also when one opens. */
  private readonly givenUp = new Set<string>();
  /** When a page last asked for a session, in milliseconds. */
  private readonly askedFor = new Map<string, number>();
  private erasing: Promise<boolean> | undefined;
  private closed = false;
  private readonly reportedForgotten = new Set<string>();
  /** The opening record of a session that retention removed, held until new work arrives. */
  private readonly earlierStarts = new Map<string, CanonicalEvent>();
  /** The model such a session last named. A provider may say it once and never again. */
  private readonly earlierModels = new Map<string, string>();
  /** A new title or model of a removed session, held until work shows that somebody is in it. */
  private readonly heldUpdates = new Map<string, Map<string, CanonicalEvent>>();
  /** The spans a person paused. Nothing the providers date into one is recorded. */
  pausedIntervals: readonly PausedInterval[] = [];
  /** Since when a person has paused it now. That span has no end yet, so it is not among those. */
  pausedSince: string | undefined;
  /** Known non-pause recording gaps handed to session pages. */
  recordingGaps: ReadonlyArray<{ from: string | null; to: string | null }> = [];
  /** Whether the latest dated record of a session was in a pause, for the undated ones after it. */
  private readonly inPause = new Map<string, boolean>();
  /** Calls left out because they began in a pause; their results come later and are left out too. */
  private readonly callsInPause = new Set<string>();
  /** Results that came before their calls, which may be of a pause, until the calls say when they began. */
  private readonly heldResults = new Map<string, CanonicalEvent[]>();
  /** What was hidden in each session since the start. It is never stored, so a restart forgets it. */
  private readonly known = new Map<string, KnownValues>();
  private readonly readCache = new Map<string, RunState>();
  /**
   * The stop every coordinator is loaded with. Held here rather than read from the store on each
   * load: it is one value for the whole daemon, and a coordinator is created on the ingest path.
   */
  private explainerCadence: ExplainerCadence = 'off';
  /** Handed to every coordinator this registry loads; see `CoordinatorOptions.now`. */
  private readonly now: (() => number) | undefined;
  /** Handed to every coordinator this registry loads; see `CoordinatorOptions.explainSince`. */
  private readonly explainSince: string;
  /** Reads the daemon's current helper routing at call time, so settings apply without a restart. */
  private readonly explainerChoice: (() => StoredExplainerChoice) | undefined;
  private readonly explainSession:
    | ((state: RunState, signal?: AbortSignal) => Promise<ExplanationAttempt>)
    | undefined;

  /** Reads a stored session anew between other work, see `HistoryWarmup`. Set by the daemon. */
  bringUp?: (sessionId: string) => Promise<void>;

  constructor(
    store: SalidiumStore,
    opts: {
      explainerCadence?: ExplainerCadence;
      explainSession?: (state: RunState, signal?: AbortSignal) => Promise<ExplanationAttempt>;
      /** The stored helper choice; see `CoordinatorOptions.explainerChoice`. */
      explainerChoice?: () => StoredExplainerChoice;
      now?: () => number;
      explainSince?: string;
    } = {},
  ) {
    this.store = store;
    if (opts.explainerCadence) this.explainerCadence = opts.explainerCadence;
    this.now = opts.now;
    this.explainSince = opts.explainSince ?? '';
    this.explainSession = opts.explainSession;
    this.explainerChoice = opts.explainerChoice;
    this.listener = {
      onEvents: (sessionId, events, changes) => {
        for (const s of this.allSubscribers) {
          try {
            s(sessionId, events);
          } catch {
            /* ignore */
          }
        }
        const subs = this.eventSubscribers.get(sessionId);
        if (!subs) return;
        for (const s of subs) {
          try {
            s(events, changes);
          } catch {
            /* subscriber errors never affect ingest */
          }
        }
      },
      onSummary: (summary) => {
        for (const s of this.summarySubscribers) {
          try {
            s(summary);
          } catch {
            /* ignore */
          }
        }
      },
    };
    this.evictTimer = setInterval(() => this.evictIdle(), 60_000);
    this.evictTimer.unref?.();
  }

  /** Returns the coordinator for a session, loading it if needed. */
  get(sessionId: string, hint?: { cwd?: string }): SessionCoordinator {
    let c = this.live.get(sessionId);
    if (!c) {
      const parsed = parseSessionId(sessionId);
      const provider = (parsed?.provider ?? 'claude-code') as ProviderId;
      c = SessionCoordinator.load({
        sessionId,
        provider,
        providerSessionId: parsed?.providerSessionId ?? sessionId,
        cwd: hint?.cwd,
        store: this.store,
        listener: this.listener,
        options: {
          cadence: this.explainerCadence,
          explainSince: this.explainSince,
          known: this.memoryOf(sessionId),
          ...(this.explainSession ? { explainSession: this.explainSession } : {}),
          ...(this.explainerChoice ? { explainerChoice: this.explainerChoice } : {}),
          ...(this.now ? { now: this.now } : {}),
        },
      });
      c.onError = (err) => this.onPersistError?.(sessionId, err);
      this.live.set(sessionId, c);
      this.hasOpened(c.state);
    }
    this.lastTouched.set(sessionId, Date.now());
    return c;
  }

  /** What was hidden in a session. Undefined when it was not loaded since the start. */
  knownValues(sessionId: string): KnownValues | undefined {
    return this.known.get(sessionId);
  }

  /** Learns from entries what is a secret in a session, and stores nothing. For one file of it. */
  teacher(sessionId: string): (events: readonly CanonicalEvent[]) => void {
    return teacherOf(this.memoryOf(sessionId), {
      state: () => this.readSession(sessionId)?.state,
      event: (id) => this.store.eventById(sessionId, id),
    });
  }

  private memoryOf(sessionId: string): KnownValues {
    const known = this.known.get(sessionId) ?? new KnownValues();
    // Of one that is stored already, nobody knows what was hidden before.
    if (!this.known.has(sessionId)) known.isWhole = this.store.latestSeq(sessionId) < 0;
    known.readNames = () => {
      const session = this.live.get(sessionId) ?? this.readSession(sessionId);
      return storedNames(session?.state ?? { activities: {}, files: {} });
    };
    this.known.delete(sessionId);
    this.known.set(sessionId, known);
    for (const oldest of this.known.keys()) {
      if (this.known.size <= MAX_KNOWN_SESSIONS) break;
      if (!this.live.has(oldest)) this.known.delete(oldest);
    }
    return known;
  }

  /** Why the store takes no writes, read from what sessions are waiting to store. */
  writeFailure(): WriteFailure | undefined {
    for (const { flushError } of this.live.values()) {
      const failure = flushError === undefined ? undefined : writeFailure(flushError);
      if (failure) return failure;
    }
    return undefined;
  }

  /**
   * Resolves when {@link readSession} of a session is quick. After an update the first reading of a
   * long session takes as long as a minute, and in one piece nothing else would be answered then.
   */
  async ready(sessionId: string): Promise<void> {
    if (!this.bringUp || this.live.has(sessionId) || this.readCache.has(sessionId)) return;
    if (!this.pages.isRead(sessionId, REDUCER_VERSION)) await this.bringUp(sessionId);
  }

  /**
   * A session's current state and summary for a reader that must change nothing.
   *
   * `get` and `snapshot` load a coordinator, which writes a checkpoint on a cold load, keeps the
   * session in memory, and counts it as loaded, and loaded sessions are exempt from retention. That
   * is right for the interface a person is looking at. It is wrong for a tool polling reports: its
   * reads would decide which sessions retention may remove. This path uses a live coordinator when
   * one already exists and otherwise replays from the newest checkpoint into a small private cache,
   * without loading, persisting, or touching anything the rest of the daemon can see.
   *
   * `keep`: whether the state stays in memory for the next question.
   */
  readSession(
    sessionId: string,
    { keep = true }: { keep?: boolean } = {},
  ): { state: RunState; summary: SessionSummary } | undefined {
    const live = this.live.get(sessionId);
    if (live) return { state: live.state, summary: live.summary };
    const stored = this.store.getSession(sessionId);
    if (!stored) return undefined;
    const latest = this.store.latestSeq(sessionId);
    let state = this.readCache.get(sessionId);
    if (!state || state.latestSeq !== latest) {
      const checkpoint = this.store.latestCheckpoint(sessionId, REDUCER_VERSION);
      state =
        checkpoint?.state ??
        createInitialState({
          sessionId,
          provider: stored.provider,
          providerSessionId: stored.providerSessionId,
          cwd: stored.cwd,
        });
      const PAGE = 5000;
      let cursor = checkpoint?.seq ?? -1;
      while (cursor < latest) {
        const page = this.store.eventsAfter(sessionId, cursor, latest, PAGE);
        if (page.length === 0) break;
        replayEvents(state, page);
        cursor = page[page.length - 1]?.seq ?? latest;
      }
      this.hasOpened(state);
    }
    if (keep) {
      this.readCache.delete(sessionId);
      this.readCache.set(sessionId, state);
      for (const oldest of this.readCache.keys()) {
        if (this.readCache.size <= READ_CACHE_SESSIONS) break;
        this.readCache.delete(oldest);
      }
    }
    const summary = summarizeSession(state, (this.now ?? Date.now)());
    summary.explanationStatus = explanationIsCurrent(state.latestSeq, state.explained?.basedOnSeq)
      ? 'generated'
      : stored.explanationStatus;
    return { state, summary: this.withRefusedExplanation(summary) };
  }

  /**
   * An explanation that will not come. A call ends with the daemon that made it, so a session that
   * is not loaded has none under way. A hosted explainer will not run for OpenCode. Say so on every
   * read, including a session whose stored row never recorded an attempt.
   */
  private withRefusedExplanation(summary: SessionSummary): SessionSummary {
    if (summary.explanationStatus === 'generating' && !this.live.has(summary.id))
      return { ...summary, explanationStatus: 'failed' };
    if (summary.explanationStatus || this.explainerCadence === 'off' || !this.explainerChoice)
      return summary;
    return hostedExplanationRefused(summary.provider, this.explainerChoice())
      ? { ...summary, explanationStatus: 'unavailable' }
      : summary;
  }

  /** A session's list summary without loading it: the live one if loaded, else the stored row. */
  summaryOf(sessionId: string): SessionSummary | undefined {
    const live = this.live.get(sessionId)?.summary;
    if (live) return live;
    const stored = this.store.getSession(sessionId);
    return stored ? this.withRefusedExplanation(stored) : undefined;
  }

  peek(sessionId: string): SessionCoordinator | undefined {
    return this.live.get(sessionId);
  }

  /** The states of the sessions that are loaded, without this one. */
  *besides(sessionId: string): Generator<RunState> {
    for (const [id, session] of this.live) if (id !== sessionId) yield session.state;
  }

  ingest(
    sessionId: string,
    events: CanonicalEvent[],
    hint?: { cwd?: string; fingerprintOrigin?: 'ingest' | 'backfill'; call?: HookedCall },
  ): number {
    if (events.length === 0) return 0;
    // Pauses first: work that a pause leaves out does not bring a removed session back.
    const outside = this.pausedIntervals.length
      ? this.eventsOutsidePauses(sessionId, events)
      : events;
    const tombstone = this.store.sessionTombstone(sessionId);
    const wanted = tombstone ? this.eventsAfterRemoval(sessionId, tombstone, outside) : outside;
    if (wanted.length === 0) return 0;
    const session = this.get(sessionId, hint);
    const isReadAgain = hint?.fingerprintOrigin === 'backfill';
    const letGo = this.watchPutAway(sessionId, session.state, isReadAgain);
    try {
      return session.ingest(wanted, hint?.fingerprintOrigin, hint?.call);
    } finally {
      letGo?.();
    }
  }

  /**
   * An archived session comes back when an entry is newer than the last one it was archived with. As
   * long as nobody goes on in it, that last one moves along instead. A file that is read again can
   * tell more of the work before the session was archived.
   */
  private watchPutAway(
    sessionId: string,
    state: RunState,
    isReadAgain: boolean,
  ): (() => void) | undefined {
    const away = this.pages.putAwayOf(sessionId);
    const last = away?.lastEventAt ?? '';
    if (!away || (state.lastEventAt ?? '') > last) return undefined;
    const known = isReadAgain && away.at > last ? away.at : last;
    // A throw ends here, since a subscriber never disturbs the recording. Then the session comes back.
    return this.subscribeAll((id, events) => {
      if (id !== sessionId || events.some((event) => event.ts > known && goesOn(event))) return;
      const now = state.lastEventAt ?? '';
      if (now > last) this.pages.putAway(sessionId, away.at, now);
    });
  }

  /**
   * What happened outside every pause a person set.
   *
   * Providers write their files while Salidium is paused, and every read of a file starts at its
   * beginning, so the time of a record decides and not the place it was read from. That also holds
   * for a file read weeks later and after a restart.
   */
  private eventsOutsidePauses(sessionId: string, events: CanonicalEvent[]): CanonicalEvent[] {
    const outside: CanonicalEvent[] = [];
    const unknown = new Set<string>();
    const dated = (event: CanonicalEvent) =>
      event.tsSource === 'provider' || event.source?.channel === 'hook';
    const inside = (event: CanonicalEvent) =>
      this.pausedIntervals.some(({ from, to }) => from <= event.ts && event.ts <= to);
    // An undated file record is stamped with the time it was read, and belongs with the one before.
    // At the start of a file it belongs with the first dated one, and is left out when there is none yet.
    const first = events.find(dated);
    let paused = this.inPause.get(sessionId) ?? (first ? inside(first) : true);
    for (const event of events) {
      const channel = event.source?.channel;
      if (channel === 'salidium') {
        outside.push(event);
        continue;
      }
      if (dated(event)) paused = inside(event);
      const callId = callOf(event);
      const call = callId ? `${sessionId} ${callId}` : undefined;
      if (paused) {
        this.rememberOpening(sessionId, event);
        if (event.kind === 'tool.called' && call) {
          this.callsInPause.add(call);
          this.heldResults.delete(call);
        }
        continue;
      }
      if (callId && call) {
        // A result belongs to the pause its call began in, and so does a plan approved after it.
        if (this.callsInPause.has(call)) continue;
        if (channel === 'hook' && isResult(event) && this.mayBeOfPause(sessionId, callId, event.ts))
          unknown.add(call);
        if (unknown.has(call)) {
          this.holdResult(call, event);
          continue;
        }
      }
      outside.push(event);
      if (event.kind === 'tool.called' && call) {
        outside.push(...(this.heldResults.get(call) ?? []));
        this.heldResults.delete(call);
      }
    }
    if (first) this.inPause.set(sessionId, paused);
    if (!outside.some((event) => event.source?.channel !== 'salidium')) return outside;
    // Where the session runs is said once, at its start.
    return [...this.takeOpening(sessionId), ...outside];
  }

  private holdResult(call: string, event: CanonicalEvent): void {
    this.heldResults.set(call, [...(this.heldResults.get(call) ?? []), event]);
    const [oldest] = this.heldResults.keys();
    if (oldest && this.heldResults.size > MAX_HELD_RESULTS) this.heldResults.delete(oldest);
  }

  /**
   * Whether a hook speaks of a call that no record names yet, soon after a pause. The call may have
   * begun in it. Its own hook or the file of the session says so, mostly within a moment.
   */
  private mayBeOfPause(sessionId: string, callId: string, ts: string): boolean {
    const end = this.pausedIntervals.findLast(({ to }) => to <= ts)?.to;
    if (end === undefined || Date.parse(ts) - Date.parse(end) > DAY_MS) return false;
    return !this.readSession(sessionId)?.state.activities[callId];
  }

  private rememberOpening(sessionId: string, event: CanonicalEvent): void {
    if (event.kind === 'session.started') {
      // Where it runs still holds later. Its branch and its title are of the part that is left out.
      const { gitBranch: _branch, title: _title, ...start } = event;
      this.earlierStarts.set(sessionId, start);
    }
    if (event.kind === 'session.updated' && event.model)
      this.earlierModels.set(sessionId, event.model);
  }

  /** The opening record that was left out, with the last model that was, once. */
  private takeOpening(sessionId: string): CanonicalEvent[] {
    const start = this.earlierStarts.get(sessionId);
    const model = this.earlierModels.get(sessionId);
    this.earlierStarts.delete(sessionId);
    this.earlierModels.delete(sessionId);
    if (start?.kind !== 'session.started') return [];
    return [model ? { ...start, model } : start];
  }

  /**
   * What a removed session may still record.
   *
   * Providers keep the session id when a person resumes, and append to the same file. The limit
   * that removed a session applies to what it held then, so later work starts it again and the
   * tombstone stays as the line that keeps the old part out of every later read of the file. A
   * session a person forgot stays forgotten whatever happens in it, and that is reported.
   */
  private eventsAfterRemoval(
    sessionId: string,
    tombstone: SessionTombstone,
    events: CanonicalEvent[],
  ): CanonicalEvent[] {
    const since = Date.parse(tombstone.expired ? tombstone.cutoff : tombstone.deletedAt);
    const later: CanonicalEvent[] = [];
    let current = false;
    for (const event of events) {
      const { channel } = event.source ?? {};
      if (channel === 'salidium') {
        // Our own notes about a session, such as a late Git snapshot, are not work done in it.
        if (tombstone.expired && this.summaryOf(sessionId)) later.push(event);
        continue;
      }
      // A file record without a time of its own is stamped with the time it was read. It belongs
      // with the record before it.
      if (event.tsSource === 'provider' || channel === 'hook')
        current = Date.parse(event.ts) > since;
      if (current) later.push(event);
      else if (tombstone.expired) this.rememberOpening(sessionId, event);
    }
    if (later.length === 0) return later;
    if (!tombstone.expired) {
      if (!this.reportedForgotten.has(sessionId)) {
        this.reportedForgotten.add(sessionId);
        this.onForgottenActivity?.(sessionId, tombstone.deletedAt);
      }
      return [];
    }
    // The record that opens the file is older than the limit, and it alone says where the session
    // runs. It comes back with the first new work and never on its own.
    if (!this.summaryOf(sessionId) && !later.some(isWork)) {
      const held = this.heldUpdates.get(sessionId) ?? new Map<string, CanonicalEvent>();
      for (const event of later) held.set(event.id, event);
      this.heldUpdates.set(sessionId, held);
      return [];
    }
    // The new events must not be counted on from the old ones, nor be erased with them. This can
    // fail, so it comes before anything that is held here is taken: the next try needs it too.
    this.store.eraseForgotten?.({ sessionId });
    const held = [...(this.heldUpdates.get(sessionId)?.values() ?? [])];
    this.heldUpdates.delete(sessionId);
    return [...this.takeOpening(sessionId), ...held, ...later];
  }

  /** Persists one session's accepted events before an external recovery cursor is advanced. */
  flush(sessionId: string): boolean {
    return this.live.get(sessionId)?.flush() ?? true;
  }

  listSessions(limit?: number): SessionSummary[] {
    const fromStore = this.store.listSessions(limit).map((summary) => this.agedNow(summary));
    const byId = new Map(fromStore.map((s) => [s.id, s]));
    for (const [id, c] of this.live) byId.set(id, c.summary);
    // Salidium's own enrichment calls are real agent sessions; they are not the user's work.
    return (
      [...byId.values()]
        // Title as well as the flag: a summary persisted before the first turn arrived has no
        // flag yet, but its title is the marker-prefixed prompt.
        .filter(isUserSession)
        .map((summary) => this.withRefusedExplanation(summary))
        .sort(byRecency)
    );
  }

  /** Whether a session was here and is deleted. A helper of Salidium never was here. */
  isDeleted(sessionId: string): boolean {
    const tombstone = this.store.sessionTombstone(sessionId);
    return tombstone !== undefined && !tombstone.helper;
  }

  /** All sessions of the person, also those that the list leaves out, as they stand now. */
  everySession(): Map<string, Omit<KnownSession, 'at'>> {
    const known = new Map<string, Omit<KnownSession, 'at'>>(
      this.store.everySession().map((session) => [session.id, session]),
    );
    for (const { summary } of this.live.values())
      if (isUserSession(summary)) known.set(summary.id, knownOf(summary));
    return known;
  }

  /** What the search over all sessions reads: the store alone, where their words are too. */
  toSearch(): SearchedStore {
    return {
      sessions: (ids) => (ids ? this.store.knownSessions(ids) : this.store.everySession()),
      withWords: () => this.pages.withWords(),
      words: (ids) => this.pages.wordsOf(ids),
      isUnreadable: (id) => this.isUnreadable(id),
    };
  }

  /**
   * The sessions matching a query, over the whole store, with the size of the matched set and of
   * the store beside them.
   *
   * The live coordinators are an overlay here rather than an extra source: a row the store returned
   * is replaced by its live summary, but a live session the query did not find is not added. That
   * is a deliberate narrowing. A coordinator upserts its summary inside every flush on a 40 ms
   * timer, and the four searched fields (title, repo, cwd, provider session id) are fixed after
   * the first record, so the only session the store can be missing is one under 40 ms old, which
   * the summary stream pushes to the panel within 100 ms anyway. The alternative, unioning
   * live-only matches in and incrementing `matched`, makes the number a sum of two sources, and
   * then the panel can show a row the number it prints does not count.
   */
  searchSessions(opts: { query?: string; limit?: number } = {}): SessionList {
    const query = opts.query?.trim() ?? '';
    // Lowercased here, not in SQL: this is the same casing rule the browser's matcher applied, and
    // SQLite's lower() is ASCII-only.
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    const { sessions, matched, total } = this.store.searchSessions(terms, opts.limit);
    const byId = new Map(sessions.map((s) => [s.id, this.agedNow(s)]));
    for (const [id, c] of this.live) if (byId.has(id)) byId.set(id, c.summary);
    return {
      sessions: [...byId.values()]
        .filter(isUserSession)
        .map((summary) => this.withRefusedExplanation(summary))
        .sort(byRecency),
      matched,
      total,
      query,
    };
  }

  /** A stored summary keeps the status of the moment it was written. Silence has aged it since. */
  private agedNow(summary: SessionSummary): SessionSummary {
    const status = effectiveStatus(summary, (this.now ?? Date.now)());
    return status === summary.status ? summary : { ...summary, status };
  }

  /** Whether Salidium writes explanations at all. */
  get writesExplanations(): boolean {
    return this.explainerCadence !== 'off';
  }

  /** The stop new coordinators are loaded with, and the one every live coordinator now follows. */
  setExplainerCadence(cadence: ExplainerCadence): void {
    this.explainerCadence = cadence;
    for (const c of this.live.values()) c.setCadence(cadence);
  }

  /**
   * What Salidium observed its own explainer consume, or undefined when it observed nothing.
   *
   * Read from the store, which folds per response in SQL. It was summed from the coordinators the
   * daemon happened to be holding, on the reasoning that they had already collapsed their own
   * events. That is true, but `this.live` starts empty on every start and is evicted after 60 s idle, so
   * the figure was `undefined` on essentially every read and reset on restart. For a number whose
   * whole job is to say what the explainer has cost so far, the only reading that answers the
   * question is the one over everything recorded.
   *
   * The claim that stood here, that `--no-session-persistence` means the explainer writes no
   * transcript to read, is not true. The flag is passed (`explainerBackends.ts`), and Claude Code
   * can write a transcript anyway; some of those sessions also carry usage records.
   *
   * Still undefined rather than a row of zeroes when nothing was observed, so the surface can omit
   * itself instead of printing a confident nothing.
   */
  explainerUsage(): ExplainerUsage | undefined {
    return this.store.usageTotals(true);
  }

  /** The same reading for the user's own sessions, which is the larger of the two by far. */
  ownUsage(): ExplainerUsage | undefined {
    return this.store.usageTotals(false);
  }

  snapshot(sessionId: string, recentChanges = 200): SessionSnapshot | undefined {
    const c =
      this.live.get(sessionId) ??
      (this.store.getSession(sessionId) ? this.get(sessionId) : undefined);
    if (!c) return undefined;
    c.flush();
    return {
      summary: c.summary,
      state: c.state,
      reducerVersion: REDUCER_VERSION,
      seq: c.state.latestSeq,
      changes: this.store.changesBefore(sessionId, c.state.latestSeq, recentChanges),
    };
  }

  /** State as of `seq` (inclusive), replayed from the nearest checkpoint at or before it. */
  stateAt(
    sessionId: string,
    seq: number,
  ): { state: RunState; changes: SemanticChange[] } | undefined {
    const c =
      this.live.get(sessionId) ??
      (this.store.getSession(sessionId) ? this.get(sessionId) : undefined);
    if (!c) return undefined;
    c.flush();
    const cp = this.store.checkpointAtOrBefore(sessionId, REDUCER_VERSION, seq);
    const base = cp
      ? cloneState(cp.state)
      : createInitialState({
          sessionId,
          provider: c.state.provider,
          providerSessionId: c.state.providerSessionId,
          cwd: c.state.cwd,
        });
    const PAGE = 5000;
    let cursor = cp?.seq ?? -1;
    while (cursor < seq) {
      const page = this.store.eventsAfter(sessionId, cursor, seq, PAGE);
      if (page.length === 0) break;
      replayEvents(base, page, seq);
      cursor = page[page.length - 1]?.seq ?? cursor;
      if (page.length < PAGE) break;
    }
    return { state: base, changes: this.store.changesRange(sessionId, -1, seq) };
  }

  eventsAfter(
    sessionId: string,
    afterSeq: number,
    untilSeq?: number,
    limit?: number,
  ): StoredEvent[] {
    const c = this.live.get(sessionId);
    c?.flush();
    return this.store.eventsAfter(sessionId, afterSeq, untilSeq, limit);
  }

  eventById(sessionId: string, eventId: string): StoredEvent | undefined {
    this.live.get(sessionId)?.flush();
    return this.store.eventById(sessionId, eventId);
  }

  /** The files this session was read from, under the names they had when they were last read. */
  sourcePaths(sessionId: string): string[] {
    return this.store.sourcesForSession(sessionId).map((source) => source.path);
  }

  rawFingerprint(sessionId: string, eventId: string, path: string, line: number) {
    return this.store.rawFingerprint(sessionId, eventId, path, line);
  }

  changesRange(sessionId: string, afterSeq: number, untilSeq: number): SemanticChange[] {
    this.live.get(sessionId)?.flush();
    return this.store.changesRange(sessionId, afterSeq, untilSeq);
  }

  subscribe(sessionId: string, sub: EventSubscriber): () => void {
    let set = this.eventSubscribers.get(sessionId);
    if (!set) {
      set = new Set();
      this.eventSubscribers.set(sessionId, set);
    }
    set.add(sub);
    return () => {
      set?.delete(sub);
      if (set && set.size === 0) this.eventSubscribers.delete(sessionId);
    };
  }

  /** Receives accepted events for every session (used by enrichers). */
  subscribeAll(sub: (sessionId: string, events: StoredEvent[]) => void): () => void {
    this.allSubscribers.add(sub);
    return () => this.allSubscribers.delete(sub);
  }

  subscribeSummaries(sub: SummarySubscriber): () => void {
    this.summarySubscribers.add(sub);
    return () => this.summarySubscribers.delete(sub);
  }

  get pages(): PageTables {
    return this.store.pages;
  }

  /**
   * Sessions that are still to be read again. A loaded one is read, also before its first
   * checkpoint, and one that was given up waits for nothing.
   */
  countUnread(): number {
    const besides = [...this.live.keys(), ...this.givenUp];
    return this.store.countSessionsNeedingReplay?.(REDUCER_VERSION, besides) ?? 0;
  }

  isUnreadable(sessionId: string): boolean {
    return this.unreadable.has(sessionId) && !this.live.has(sessionId);
  }

  /** The record of a session could not be read again. The list says so. */
  setUnreadable(sessionId: string): void {
    this.unreadable.add(sessionId);
    this.givenUp.add(sessionId);
    this.announce(sessionId);
  }

  /** A session of which no entry is left opens too, and there is still nothing to read. */
  private hasOpened({ sessionId, latestSeq }: RunState): void {
    if (latestSeq >= 0) this.unreadable.delete(sessionId);
  }

  /** Somebody looks at the page of a session. The limit in days leaves it alone for a day. */
  isLookedAt(sessionId: string): void {
    this.askedFor.set(sessionId, (this.now ?? Date.now)());
  }

  /**
   * Sends the summary of a session once more, because something changed that is no event: it was
   * archived, or its row is new. Only streams that carry such things hear of it.
   */
  announce(sessionId: string): void {
    const summary = this.summaryOf(sessionId);
    if (!summary) return;
    const aged = this.agedNow(summary);
    for (const subscriber of this.announcementSubscribers) {
      try {
        subscriber(aged);
      } catch {
        /* ignore */
      }
    }
  }

  subscribeAnnouncements(sub: SummarySubscriber): () => void {
    this.announcementSubscribers.add(sub);
    return () => this.announcementSubscribers.delete(sub);
  }

  /** What a person has paused, before and now. Who shows a list of sessions hears of it. */
  setPauses(before: readonly PausedInterval[], since: string | undefined): void {
    this.pausedIntervals = before;
    this.pausedSince = since;
    for (const subscriber of this.pauseSubscribers) subscriber();
  }

  subscribePauses(sub: () => void): () => void {
    this.pauseSubscribers.add(sub);
    return () => this.pauseSubscribers.delete(sub);
  }

  subscribeRemovals(sub: RemovalSubscriber): () => void {
    this.removalSubscribers.add(sub);
    return () => this.removalSubscribers.delete(sub);
  }

  private notifyRemoved(sessionId: string): void {
    this.readCache.delete(sessionId);
    this.known.delete(sessionId);
    this.unreadable.delete(sessionId);
    this.givenUp.delete(sessionId);
    this.askedFor.delete(sessionId);
    for (const subscriber of this.removalSubscribers) {
      try {
        subscriber(sessionId);
      } catch {
        /* subscriber errors never affect deletion */
      }
    }
  }

  /** Resolves when the store takes writes. While its file is written anew it takes none. */
  async whenWritable(): Promise<void> {
    await this.store.whenWritable?.();
  }

  /** Returns what outside the store could not be removed. */
  forget(sessionId: string): readonly string[] {
    const c = this.live.get(sessionId);
    const stored = c?.summary ?? this.store.getSession(sessionId);
    const userSession = stored ? isUserSession(stored) : true;
    // When the store refuses this, the session and what waits to be written of it have to stay.
    const wasStored = this.store.forgetSession(sessionId);
    if (c) {
      c.discard();
      this.live.delete(sessionId);
    }
    this.lastTouched.delete(sessionId);
    this.readCache.delete(sessionId);
    this.known.delete(sessionId);
    if (!wasStored) return [];
    if (userSession) this.notifyRemoved(sessionId);
    return this.onRemoved?.([sessionId]) ?? [];
  }

  /**
   * Erases what forgotten sessions recorded, between other work. True when nothing of it is left.
   * What a stop or an error leaves is taken up by the next call, also after a restart.
   */
  eraseForgotten(): Promise<boolean> {
    this.erasing ??= this.eraseInSlices();
    return this.erasing;
  }

  private async eraseInSlices(): Promise<boolean> {
    try {
      for (;;) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        await this.whenWritable();
        if (this.closed) return false;
        if (this.store.eraseForgotten?.({ sliceMs: ERASE_SLICE_MS }) ?? true) return true;
      }
    } finally {
      this.erasing = undefined;
    }
  }

  /** One slice of `SalidiumStore.tidy` for the sessions that are not loaded. */
  tidy(sliceMs: number): boolean {
    return this.store.tidy?.({ sliceMs, loaded: [...this.live.keys()] }) ?? true;
  }

  previewDeletion(scope: StorageDeletionScope, now = new Date()): StorageDeletionPreview {
    this.flushAll();
    if (!this.store.previewStorageDeletion) {
      throw new Error('storage deletion preview is not supported by this store');
    }
    const exclude = scope.kind === 'retention' ? this.keptFromLimit(scope.days, now) : [];
    return this.store.previewStorageDeletion(scope, now, exclude);
  }

  deleteSessions(
    scope: StorageDeletionScope,
    expectedSessions?: number,
    now = new Date(),
    onCommitted?: () => void,
  ): AppliedStorageDeletion {
    this.flushAll();
    if (!this.store.applyStorageDeletion) {
      throw new Error('storage deletion is not supported by this store');
    }
    const exclude = scope.kind === 'retention' ? this.keptFromLimit(scope.days, now) : [];
    const applied = this.store.applyStorageDeletion(scope, now, exclude, expectedSessions);
    if (applied.status === 'deleted') {
      onCommitted?.();
      const userIds = new Set(applied.removedUserSessionIds ?? applied.removedSessionIds);
      for (const id of applied.removedSessionIds) {
        const c = this.live.get(id);
        if (c) {
          c.discard();
          this.live.delete(id);
        }
        this.lastTouched.delete(id);
        this.readCache.delete(id);
        this.known.delete(id);
        if (userIds.has(id)) this.notifyRemoved(id);
      }
      const left = this.onRemoved?.(scope.kind === 'all' ? 'all' : applied.removedSessionIds) ?? [];
      if (left.length > 0)
        return { ...applied, result: { ...applied.result, leftBehind: [...left] } };
    }
    return applied;
  }

  /**
   * Sessions that a limit in days leaves alone: every loaded one, those whose page somebody looked
   * at within a day, and those in a database the agent used since, as long as that was not read.
   * Collection may be paused or the provider switched off.
   */
  private keptFromLimit(policy: RetentionDays, now: Date): string[] {
    const kept = [...this.live.keys()];
    for (const [id, at] of this.askedFor) {
      if (now.getTime() - at < DAY_MS) kept.push(id);
      else this.askedFor.delete(id);
    }
    if (policy === 'forever') return kept;
    const since = new Date(now.getTime() - policy * 24 * 60 * 60_000).toISOString();
    for (const source of this.store.allSources())
      if (inDatabaseUsedSince(source, since) && !this.hasReadDatabase(storePathOf(source.path)))
        kept.push(source.sessionId);
    return kept;
  }

  /** Applies the configured policy to what `keptFromLimit` does not leave alone. */
  applyRetention(now = new Date(), batchSize = 50): RetentionPreview {
    this.flushAll();
    const policy = this.store.retentionPolicy();
    const exclude = this.keptFromLimit(policy, now);
    const removed = this.store.applyRetention(policy, now, batchSize, exclude);
    for (const row of removed.sessions) this.notifyRemoved(row.id);
    if (removed.sessions.length > 0) this.onRemoved?.(removed.sessions.map((row) => row.id));
    return removed;
  }

  flushAll(): void {
    for (const c of this.live.values()) c.flush();
  }

  /**
   * Unloads a session, so its next use reads it from the store again. False while a write of it
   * waits for a retry, or its explanation is being written: unloading then would lose them.
   */
  release(sessionId: string): boolean {
    this.readCache.delete(sessionId);
    const c = this.live.get(sessionId);
    if (!c) return true;
    if (!c.flush() || c.isExplaining) return false;
    c.discard();
    this.live.delete(sessionId);
    this.lastTouched.delete(sessionId);
    return true;
  }

  private evictIdle(maxIdleMs = 30 * 60_000): void {
    const now = Date.now();
    for (const [id, c] of this.live) {
      const touched = this.lastTouched.get(id) ?? 0;
      const hasSubscribers = (this.eventSubscribers.get(id)?.size ?? 0) > 0;
      const isSilent = now - touched > maxIdleMs && c.state.status !== 'working';
      if (!hasSubscribers && isSilent && !c.owesExplanation) {
        c.close();
        this.live.delete(id);
        this.lastTouched.delete(id);
      }
    }
  }

  close(): void {
    this.closed = true;
    if (this.evictTimer) clearInterval(this.evictTimer);
    for (const c of this.live.values()) c.close();
    this.live.clear();
  }
}
