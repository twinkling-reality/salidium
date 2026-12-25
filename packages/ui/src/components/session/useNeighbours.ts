import type { SessionSummary } from '@salidium/protocol';
import { useSessions } from '../sessions/useSessions.ts';

/** The sessions before and after this one, in the order of the list. What was put away is left out. */
export function useNeighbours(id: string): { next?: SessionSummary; previous?: SessionSummary } {
  const all = useSessions().filter((one) => one.id === id || !one.away);
  const at = all.findIndex((one) => one.id === id);
  if (at < 0 || all.length < 2) return {};
  return { next: all[(at + 1) % all.length], previous: all.at(at - 1) };
}
