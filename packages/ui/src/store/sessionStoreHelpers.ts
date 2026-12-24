import { isOwnSummary, type RunState } from '@salidium/core';
import type {
  Facet,
  SemanticChange,
  SessionList,
  SessionSummary,
  StorageDeletionResult,
} from '@salidium/protocol';

/** Every kind of change the log records, in the order the rail and the table list them. */
export const ALL_FACETS: Facet[] = ['status', 'what', 'why', 'how', 'verified', 'left', 'review'];

export type ConnectionStatus = 'connecting' | 'open' | 'reconnecting' | 'closed';

export type OperationsAction =
  | 'collection'
  | 'policy'
  | 'reset'
  | 'drain'
  | 'alert'
  | 'disconnect'
  | 'connect'
  | 'storage-delete'
  | 'storage-compact';

/** Why a session's snapshot could not be loaded; rendered in place of the session. */
export interface LiveError {
  kind: 'not-found' | 'unreachable' | 'failed';
  message: string;
}

export interface LiveSession {
  state: RunState;
  /** Bumped whenever `state` was mutated by the reducer; components key memoization on it. */
  revision: number;
  changes: SemanticChange[];
  connection: ConnectionStatus;
  /** History scrubbing: state as of a past moment (undefined = live). */
  scrub?: { ts: string; seq: number; state: RunState; loading: boolean };
  /** Sequence number when the user last looked at this session (for "since you looked"). */
  lastSeenSeq: number;
}

export interface SessionSearch {
  /** Trimmed, as it was sent. */
  query: string;
  /** Matched ids in the daemon's order, or undefined for the default view, which is not a search. */
  ids: string[] | undefined;
  /** How many user sessions matched over the whole store. `ids` is the newest page of them. */
  matched: number;
  /** How many user sessions the store holds. Independent of the query. */
  total: number;
}

/** History is displayed in wall-clock order; seq breaks ties (multi-source ingest can be out of order). */
export function byTime(a: SemanticChange, b: SemanticChange): number {
  return a.ts.localeCompare(b.ts) || a.seq - b.seq || a.ordinal - b.ordinal;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Why a deletion is not complete, when something about the sessions had to stay. */
export function notRemoved({ leftBehind }: StorageDeletionResult): string | undefined {
  return leftBehind?.length ? `Not removed: ${leftBehind.join('; ')}.` : undefined;
}

/**
 * Salidium's own enrichment runs are agent sessions too. The daemon filters them, but a session's
 * opening summary has no title yet, so one can arrive before it is knowable.
 */
export function merged(
  current: Record<string, SessionSummary>,
  list: SessionSummary[],
): Record<string, SessionSummary> {
  const sessions = { ...current };
  for (const item of list) {
    if (isOwnSummary(item)) {
      delete sessions[item.id];
      continue;
    }
    sessions[item.id] = item;
  }
  return sessions;
}

const lastSeen = (s: SessionSummary) => s.lastEventAt ?? s.startedAt ?? '';

export function sortIds(sessions: Record<string, SessionSummary>): string[] {
  return Object.values(sessions)
    .sort((a, b) => lastSeen(b).localeCompare(lastSeen(a)))
    .map((s) => s.id);
}

/**
 * The sessions of the page that the daemon no longer has. `list` is its newest part when the store
 * is larger, and then an older session that is not in it may still be there.
 */
export function removedSessions(
  held: Record<string, SessionSummary>,
  { sessions, matched }: Pick<SessionList, 'sessions' | 'matched'>,
  told: ReadonlySet<string>,
): string[] {
  const there = new Set(sessions.map((s) => s.id));
  const from = sessions.length < matched ? sessions.map(lastSeen).sort()[0] : '';
  return Object.values(held)
    .filter((s) => !there.has(s.id) && !told.has(s.id))
    .filter((s) => from === '' || (from !== undefined && lastSeen(s) > from))
    .map((s) => s.id);
}
