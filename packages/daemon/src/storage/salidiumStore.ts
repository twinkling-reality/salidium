import type { RunState } from '@salidium/core';
import type {
  CanonicalEvent,
  SemanticChange,
  SessionSummary,
  StorageComposition,
  StorageDeletionPreview,
  StorageDeletionResult,
  StorageDeletionScope,
  StoredEvent,
} from '@salidium/protocol';
import type { PageTables } from './pageTables.ts';

export type AppliedStorageDeletion =
  | {
      status: 'deleted';
      result: StorageDeletionResult;
      removedSessionIds: string[];
      removedUserSessionIds?: string[];
    }
  | {
      status: 'conflict';
      current: StorageDeletionPreview;
    };

export interface UsageTotals {
  messages: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export type RetentionDays = 'forever' | 30 | 90 | 365;

export interface RetentionPreview {
  policy: RetentionDays;
  cutoff?: string;
  sessions: Array<{
    id: string;
    title?: string;
    lastEventAt?: string;
    eventCount: number;
    bytes: number;
  }>;
  /** Sessions older than the limit that stay, because their files may hold work not read yet. */
  kept: string[];
  eventCount: number;
  bytes: number;
}

export interface ReingestJob {
  id: number;
  path: string;
  sessionId: string;
  provider: string;
  agentId?: string;
  parserRevision: string;
  status: 'queued' | 'running' | 'completed' | 'missing' | 'failed';
  attempts: number;
  requestedAt: string;
  error?: string;
}

export interface RawRecordFingerprint {
  path: string;
  line: number;
  recordHash: string;
  capturedAt: string;
  origin: 'ingest' | 'backfill';
  sessionId: string;
  eventId: string;
}

export interface SourceCursor {
  path: string;
  sessionId: string;
  provider: string;
  agentId?: string;
  inode?: number;
  byteOffset: number;
  lineNo: number;
}

export interface AuditMessageRow {
  text: string;
  phase: 'commentary' | 'final';
}

export interface CheckpointRow {
  seq: number;
  reducerVersion: string;
  state: RunState;
}

export interface SessionSearchResult {
  sessions: SessionSummary[];
  matched: number;
  total: number;
}

/** Privacy-minimized inputs retained for bounded operational rate calculations. */
export interface HealthHistorySample {
  observedAt: string;
  queueFiles: number | null;
  queueBytes: number | null;
  storeBytes: number | null;
  activeGaps: number;
  totalGaps: number;
  daemonState: 'running' | 'unresponsive' | 'stopped';
  collectionState: 'active' | 'paused';
  maintenancePhase: string | null;
}

export interface UsageBackfillProgress {
  complete: boolean;
  scannedEvents: number;
}

/**
 * Internal persistence contract. SQLite remains Salidium's authoritative event store; this seam
 * exists so the daemon core is testable and so future storage work has a versioned boundary
 * instead of being spread through ingestion and projection code.
 */
export interface SessionNeedingReplay {
  sessionId: string;
  provider: string;
  providerSessionId: string;
  cwd: string;
  latestSeq: number;
}

/** What remains of a removed session: when it went, and why. */
export interface SessionTombstone {
  deletedAt: string;
  /** The session held nothing newer than this when it was removed. */
  cutoff: string;
  /** Removed by the retention limit, as opposed to a person who asked for it to be forgotten. */
  expired: boolean;
  /** It was never recorded: an agent that Salidium itself started, see `refuseHelper`. */
  helper?: true;
}

/** How far the pass that cleans stored history with the current redaction rules has come. */
export interface HistoryCleaningRecord {
  redactionVersion: string;
  /** Sessions first, then the pages and the log that still hold what was replaced. */
  phase: 'sessions' | 'pages' | 'done';
  /** The last finished session, in id order. */
  afterSession: string;
  /** The session at work, and the last event read in it. */
  session?: string;
  afterSeq?: number;
  sessionChanged?: boolean;
  changedSessions: number;
  changedEvents: number;
  /** The highest number that a hidden secret of that session has, up to the event `numberedTo`. */
  number?: number;
  numberedTo?: number;
  failedSessions: number;
  /** The sessions that could not be cleaned. The next start tries them again. */
  failed?: string[];
  /** Only sessions written since this time, or named in `retry`, are read. Absent: all of them. */
  since?: string;
  retry?: string[];
  /** Another round for what an older version wrote while this one was under way. */
  nextSince?: string;
  /**
   * Until when this version is known to have done all the writing. A session written later was
   * written by a version that may not know the current rules.
   */
  ownUntil?: string;
  /**
   * The reducer version for which every session is renewed after this pass, so that both are counted
   * as one update, also after a restart. A later version has another one and counts from its start.
   */
  renewalTo?: string;
}

export interface SessionToClean {
  sessionId: string;
  /** Salidium caused it itself, by its first prompt. The mark of an older version is not enough. */
  own: boolean;
}

/** A session as far as its names, its place and its last entry go. Null is what it does not have. */
export interface KnownSession {
  id: string;
  /** The id that its own program knows it by. */
  providerSessionId: string;
  title: string | null;
  titleSource: SessionSummary['titleSource'] | null;
  /** The main folder of a worktree, the top of its repository, and the folder in which it runs. */
  mainRoot: string | null;
  repoRoot: string | null;
  cwd: string | null;
  lastEventAt: string | null;
  latestSeq: number;
  /** The time by which the list is ordered, or an empty text. */
  at: string;
}

export interface SalidiumStore {
  /** What the page of a session and the list keep beside its events. */
  readonly pages: PageTables;
  transaction<T>(fn: () => T): T;
  insertEvents(events: StoredEvent[]): void;
  insertChanges(changes: SemanticChange[], reducerVersion: string): void;
  replaceChanges(sessionId: string, changes: SemanticChange[], reducerVersion: string): void;
  changeLogIsStale(sessionId: string, reducerVersion: string): boolean;
  upsertSession(summary: SessionSummary): void;
  saveCheckpoint(
    sessionId: string,
    seq: number,
    reducerVersion: string,
    state: RunState,
    keep?: number,
  ): void;
  latestCheckpoint(sessionId: string, reducerVersion: string): CheckpointRow | undefined;
  checkpointAtOrBefore(
    sessionId: string,
    reducerVersion: string,
    seq: number,
  ): CheckpointRow | undefined;
  deleteCheckpoints(sessionId: string): void;
  /**
   * For a session that is unloaded: the next load reads the newest one, and stepping back in time
   * replays the events. The older ones only make that quicker while somebody works in it.
   */
  keepNewestCheckpoint?(sessionId: string): void;
  /**
   * Removes what nothing reads any more and older versions left: every checkpoint but the newest of
   * sessions that are not loaded, and the second copy of a hash that its event has itself. Works for
   * about `sliceMs` and returns whether all is done.
   */
  tidy?(options?: { sliceMs?: number; loaded?: readonly string[] }): boolean;
  eventsAfter(
    sessionId: string,
    afterSeq: number,
    untilSeq?: number,
    limit?: number,
  ): StoredEvent[];
  eventById(sessionId: string, eventId: string): StoredEvent | undefined;
  existingEventIds(sessionId: string, eventIds: readonly string[]): string[];
  /** The requests, words and compactions that are stored with one of these times. */
  wordsAt(sessionId: string, times: readonly string[]): StoredEvent[];
  eventIds(sessionId: string): string[];
  latestSeq(sessionId: string): number;
  changesBefore(sessionId: string, beforeSeq: number, limit: number): SemanticChange[];
  changesRange(sessionId: string, afterSeq: number, untilSeq: number): SemanticChange[];
  searchSessions(terms: string[], limit?: number): SessionSearchResult;
  listSessions(limit?: number): SessionSummary[];
  /** What names each session of the person, the newest first. No summary is read whole for it. */
  everySession(): KnownSession[];
  /** The same of those that have one of these ids, in no order. */
  knownSessions(ids: readonly string[]): KnownSession[];
  getSession(id: string): SessionSummary | undefined;
  usageTotals(internal: boolean): UsageTotals | undefined;
  /** Optional for injected stores; SQLite reconstructs old usage cooperatively after startup. */
  /**
   * Sessions with events and no checkpoint at `reducerVersion`, which the next load would replay
   * from the start, newest activity first. Salidium's own sessions are left out.
   */
  sessionsNeedingReplay?(reducerVersion: string, limit: number): SessionNeedingReplay[];
  /** `besides`: sessions that are not counted. */
  countSessionsNeedingReplay?(reducerVersion: string, besides?: readonly string[]): number;
  /**
   * How many sessions needed replay when this reducer version first asked, kept durably so the
   * progress a reader sees counts the same whole across restarts.
   */
  replayTotal?(reducerVersion: string, remaining: number): number;
  /**
   * Stores a session re-derived at `reducerVersion`, exactly as its first load would: its summary,
   * the new checkpoint and the whole rewritten change log, and drops its checkpoints of other
   * versions, all in one transaction.
   */
  saveReplayedSession?(
    summary: SessionSummary,
    reducerVersion: string,
    state: RunState,
    changes: SemanticChange[],
  ): void;
  historyCleaning?(): HistoryCleaningRecord | undefined;
  saveHistoryCleaning?(record: HistoryCleaningRecord): void;
  /** Whether nothing is recorded, not even entries without their session. */
  isEmpty?(): boolean;
  /** How many sessions there are up to this id, and in all. */
  sessionsUpTo?(id: string): { upTo: number; total: number };
  /** The next session in id order, of all or of those written since a time or named in a list. */
  sessionToClean?(
    after: string,
    since?: string,
    also?: readonly string[],
  ): SessionToClean | undefined;
  toolCallsAfter?(sessionId: string, afterSeq: number, limit: number): StoredEvent[];
  rewriteEvents?(
    sessionId: string,
    rows: ReadonlyArray<{ seq: number; event: StoredEvent | null }>,
    record: HistoryCleaningRecord,
  ): void;
  rewriteSessionText?(
    sessionId: string,
    summary: SessionSummary,
    record: HistoryCleaningRecord,
  ): void;
  /** One slice of overwriting free pages; true when all are done. */
  wipeFreePages?(): boolean;
  /** Whether no page can hold bytes of what was removed or replaced. */
  pagesAreClean?(): boolean;
  /**
   * Writes the file anew beside other work. False when it is too large or there is no room. Until it
   * is done every other write fails at once, as while another program holds the store.
   */
  rebuildPagesAside?(maxBytes?: number): Promise<boolean>;
  /** Resolves when the store takes writes, at once unless its file is written anew. */
  whenWritable?(): Promise<void>;
  /** Whether its file is written anew at this moment. */
  isRebuilding?(): boolean;
  /** Empties the write-ahead log; false while a reader still needs it. */
  truncateLog?(): boolean;
  usageBackfillProgress?(): UsageBackfillProgress;
  advanceUsageBackfill?(batchSize?: number): UsageBackfillProgress;
  agentMessagesBySession(): Generator<{ sessionId: string; messages: AuditMessageRow[] }>;

  appendHealthSample(sample: HealthHistorySample, retainAfter: string, maxSamples: number): void;
  healthSamples(since: string, limit: number): HealthHistorySample[];

  recordRawFingerprint(event: CanonicalEvent, origin?: RawRecordFingerprint['origin']): boolean;
  rawFingerprint(
    sessionId: string,
    eventId: string,
    path: string,
    line: number,
  ): RawRecordFingerprint | undefined;
  getSource(path: string): SourceCursor | undefined;
  upsertSource(cursor: SourceCursor): void;
  allSources(): SourceCursor[];
  /** The next file of a provider, in order of the paths, that version 0.9.0 or older read last. */
  nextReadByOlder(provider: string, afterPath: string): SourceCursor | undefined;
  /**
   * Every provider file Salidium can durably ask an adapter to re-read. This includes ordinary
   * tail cursors and historical file references embedded in events whose old cursor row is gone.
   */
  reingestSources(): SourceCursor[];
  sourcesForSession(sessionId: string): SourceCursor[];
  clearSourceCursors(sessionId?: string): number;
  enqueueReingest(source: SourceCursor, parserRevision?: string): number;
  pendingReingestJobs(): ReingestJob[];
  reingestJobs(): ReingestJob[];
  startReingestJob(id: number): void;
  finishReingestJob(
    id: number,
    status: Extract<ReingestJob['status'], 'completed' | 'missing' | 'failed'>,
    error?: string,
  ): void;

  retentionPolicy(): RetentionDays;
  setRetentionPolicy(policy: RetentionDays): void;
  /**
   * Whether the limit in this store is the one last taken over from the configuration file.
   * `changed` is a limit that version 0.9.0 or older wrote here and nowhere else.
   */
  retentionAgreement(): 'agreed' | 'changed' | 'unset';
  /** What names the configuration file the limit was last taken over from, when known. */
  retentionStamp(): string | undefined;
  /** Takes over the limit of the configuration file and remembers that it came from there. */
  agreeRetentionPolicy(policy: RetentionDays, stamp?: string): void;
  retentionPreview(
    policy?: RetentionDays,
    now?: Date,
    limit?: number,
    excludeSessionIds?: readonly string[],
  ): RetentionPreview;
  applyRetention(
    policy?: RetentionDays,
    now?: Date,
    batchSize?: number,
    excludeSessionIds?: readonly string[],
  ): RetentionPreview;
  pinSession(sessionId: string, pinned?: boolean): boolean;
  pinnedSessionIds(): string[];
  isSessionTombstoned(sessionId: string): boolean;
  sessionTombstone(sessionId: string): SessionTombstone | undefined;
  /** Nothing is ever recorded of this session. Written before its agent starts. */
  refuseHelper(sessionId: string): void;
  forgetSession(sessionId: string, now?: Date): boolean;
  /**
   * Erases what forgotten sessions recorded, for about `sliceMs` or to the end, all of them or one.
   * Forgetting only takes a session out of every list, in one short transaction; this follows in many
   * small ones, so the write log stays small, and what a stop leaves is found again by any later
   * call. Returns whether nothing is left.
   */
  eraseForgotten?(options?: { sliceMs?: number; sessionId?: string }): boolean;
  /** The sessions in which something happened since then. */
  sessionsSince?(since: string): string[];
  /** About what is kept of a session from since then, in bytes and in parts. One alone can be large. */
  bytesSince?(sessionId: string, since: string): Iterable<number>;
  previewStorageDeletion?(
    scope: StorageDeletionScope,
    now?: Date,
    excludeSessionIds?: readonly string[],
  ): StorageDeletionPreview;
  applyStorageDeletion?(
    scope: StorageDeletionScope,
    now?: Date,
    excludeSessionIds?: readonly string[],
    expectedSessions?: number,
  ): AppliedStorageDeletion;
  /**
   * What the store is made of. One pass per table, ten seconds on a large one, so callers run it
   * off the main loop and never on a timer.
   */
  storageComposition?(projectLimit?: number): StorageComposition;
  compact(): { beforeBytes: number; afterBytes: number } | undefined;
  close(): void;
}

export type SalidiumStoreFactory = (
  path: string,
  options?: { readOnly?: boolean; pageSize?: number },
) => SalidiumStore;
