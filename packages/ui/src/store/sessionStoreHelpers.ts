import type { SessionSummary, StorageDeletionResult } from '@salidium/protocol';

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

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Why a deletion is not complete, when something about the sessions had to stay. */
export function notRemoved({ leftBehind }: StorageDeletionResult): string | undefined {
  return leftBehind?.length ? `Not removed: ${leftBehind.join('; ')}.` : undefined;
}

const lastSeen = (s: SessionSummary) => s.lastEventAt ?? s.startedAt ?? '';

export function sortIds(sessions: Record<string, SessionSummary>): string[] {
  return Object.values(sessions)
    .sort((a, b) => lastSeen(b).localeCompare(lastSeen(a)))
    .map((s) => s.id);
}
