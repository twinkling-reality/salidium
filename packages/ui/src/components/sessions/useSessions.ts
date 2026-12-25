import type { SessionSummary } from '@salidium/protocol';
import { useSessionList } from '../../hooks/useLiveSession.ts';
import { useAppStore } from '../../store/appStore.ts';

/**
 * Follows the list of sessions while one of the new pages is open. It is called once, around these
 * pages. Nothing else in the program follows the list meanwhile.
 */
export function useFollowedSessions(): void {
  useSessionList();
}

/** The sessions of the list, the newest first. */
export function useSessions(): SessionSummary[] {
  const sessions = useAppStore((s) => s.sessions);
  const order = useAppStore((s) => s.sessionOrder);
  return order.flatMap((id) => sessions[id] ?? []);
}
