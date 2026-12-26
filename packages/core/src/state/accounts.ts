import { unnumbered } from './changeLog.ts';

/** With what the agent ended a turn. `parts`: of so many messages, because it was cut at its limit. */
export interface Account {
  text: string;
  parts?: number | undefined;
}

/** So much of a text is compared. Of a longer one the recorder can have cut out the middle. */
const ENOUGH = 1_000;

/**
 * Whether one account came in twice. The program and its record both tell the end, and a long
 * message is written down in pieces, each with all that was said so far. Of an answer that was cut
 * at its limit and went on, a hook knows the last part alone.
 */
export function isSameAccount(a: Account, b: Account): boolean {
  const [x, y] = [oneLine(a.text), oneLine(b.text)];
  const [p, q] = [x.slice(0, ENOUGH), y.slice(0, ENOUGH)];
  if (p.startsWith(q) || q.startsWith(p)) return true;
  const [whole, part] = a.parts ? [x, y] : [y, x];
  return Boolean(a.parts || b.parts) && whole.endsWith(part.slice(-ENOUGH));
}

const oneLine = (text: string) => unnumbered(text).replace(/\s+/g, ' ').trim();

/** Whether the first of two such accounts tells more than the other. A longer number is not more. */
export const tellsMore = (a: Account, b: Account): boolean =>
  ((a.parts ?? 1) - (b.parts ?? 1) || unnumbered(a.text).length - unnumbered(b.text).length) > 0;
