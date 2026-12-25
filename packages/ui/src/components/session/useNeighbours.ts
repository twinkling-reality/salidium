import type { SessionSummary } from '@salidium/protocol';
import { useRef } from 'react';
import { useSessions } from '../sessions/useSessions.ts';

/**
 * The sessions before and after one, in the order of the list. What was put away is left out. When
 * the session of this page, `current`, is deleted, the page remembers where it stood.
 */
export function useNeighbours(current: string) {
  const sessions = useSessions();
  const order = useRef<string[]>([]);
  if (sessions.some(({ id }) => id === current)) order.current = sessions.map(({ id }) => id);
  return (id: string): { next?: SessionSummary; previous?: SessionSummary } => {
    const known = new Map(sessions.map((one) => [one.id, one]));
    const ids = known.has(id) ? [...known.keys()] : order.current;
    const at = ids.indexOf(id);
    if (at < 0) return {};
    // Behind the last one the list begins again.
    const others = [...ids.slice(at + 1), ...ids.slice(0, at)].flatMap((one) => {
      const session = known.get(one);
      return session && !session.away ? session : [];
    });
    return { next: others[0], previous: others.at(-1) };
  };
}
