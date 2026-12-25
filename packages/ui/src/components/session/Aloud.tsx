import type { SessionPage } from '@salidium/protocol';
import { useEffect, useRef, useState } from 'react';
import { say } from './parts.tsx';

const isOver = ({ state }: SessionPage) => state !== 'works' && state !== 'waits';

/**
 * What came between two pages of a session that is worth a word: the agent waits for the person, the
 * person asked for something new, or the agent came to its end. Nothing else, and none of its words.
 */
export function eventBetween(before: SessionPage, next: SessionPage): string | undefined {
  const turn = next.turns.at(-1);
  if (next.waits && next.waits.since !== before.waits?.since) return say.waits(next);
  if (turn?.asked && turn.id !== before.turns.at(-1)?.id)
    return say.asksNow(turn.at ?? next.last ?? '');
  if (!turn || !isOver(next) || isOver(before)) return undefined;
  const silent = turn.end?.how === 'silent' ? say.silent(turn) : undefined;
  return silent ?? say.ended(next, turn) ?? say.answered(turn);
}

/**
 * A quiet line for those who hear the page. It always stands there, because a line that comes in
 * together with its words is not read out everywhere. `page` is the newest that is known.
 */
export function Aloud({ page, deleted }: { page?: SessionPage; deleted: boolean }) {
  const before = useRef(page);
  const [words, setWords] = useState('');
  useEffect(() => {
    const last = before.current;
    before.current = page ?? last;
    if (!page || !last) return;
    const event = eventBetween(last, page);
    // That the agent waits is said only for as long as it is true.
    if (event || (last.waits && !page.waits)) setWords(event ?? '');
  }, [page]);
  return (
    <p className="sr-only" role="status">
      {deleted ? say.deleted() : words}
    </p>
  );
}
