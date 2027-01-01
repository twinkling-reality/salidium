import { useMemo, useRef } from 'react';
import { useFound } from '../sessions/Find.tsx';
import { sectionsOf } from '../sessions/sections.ts';
import { useGroups } from '../sessions/useSessions.ts';

/**
 * The sessions before and after one, in the order in which they stand in the list, or among what
 * the search found. What is archived or empty is left out. When the session of this page, `current`,
 * is deleted, the page remembers where it stood.
 */
export function useNeighbours(current: string, now: number) {
  const groups = useGroups(now);
  const found = useFound().shown?.all;
  const all = useMemo(
    () => sectionsOf(groups, now, found).flatMap(({ list }) => list),
    [groups, now, found],
  );
  const stays = new Set(
    all.flatMap(({ id, group }) => (group === 'away' || group === 'blank' ? [] : id)),
  );
  const order = useRef<string[]>([]);
  if (all.some(({ id }) => id === current)) order.current = all.map(({ id }) => id);
  return (id: string): { next?: string; previous?: string } => {
    const ids = all.some((one) => one.id === id) ? all.map((one) => one.id) : order.current;
    const at = ids.indexOf(id);
    if (at < 0) return {};
    // Behind the last one the list begins again.
    const others = [...ids.slice(at + 1), ...ids.slice(0, at)].filter((one) => stays.has(one));
    return { next: others[0], previous: others.at(-1) };
  };
}
