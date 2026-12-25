import type { SessionPage } from '@salidium/protocol';
import { useEffect, useRef, useState } from 'react';
import { say } from './parts.tsx';

const isOver = ({ state }: SessionPage) => state !== 'works' && state !== 'waits';

/** Whether the agent waits or had waited, and since when. */
const waitOf = ({ waits, state }: SessionPage) => waits && `${state} ${waits.since}`;

/**
 * What came between two pages of a session that is worth a word: the agent waits for the person, the
 * person asked for something new, the agent came to its end, or how it stands with the question to
 * another agent. Nothing else, and none of the words of an agent.
 */
export function eventBetween(before: SessionPage, next: SessionPage): string | undefined {
  const turn = next.turns.at(-1);
  const was = before.turns.at(-1);
  if (next.waits && waitOf(next) !== waitOf(before)) return say.waits(next);
  if (turn?.asked && turn.id !== was?.id) return say.asksNow(turn.at ?? next.last ?? '');
  if (next.paused && !before.paused) return say.paused(next, say.shown(next));
  if (turn && isOver(next) && !isOver(before)) {
    const silent = turn.end?.how === 'silent' ? say.silent(turn) : undefined;
    return silent ?? say.ended(next, turn) ?? say.answered(turn);
  }
  if (turn?.heard && turn.id === was?.id && !was.heard) return say.came(turn);
  return next.ask.state === before.ask.state ? undefined : (say.looking(next) ?? say.failure(next));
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
    // That the agent waits, or had waited, is said only for as long as it is true.
    if (event || (last.waits && !page.waits)) setWords(event ?? '');
  }, [page]);
  return (
    <p className="sr-only" role="status">
      {deleted ? say.deleted() : words}
    </p>
  );
}
