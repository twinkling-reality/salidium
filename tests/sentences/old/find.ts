import { type False, Reader } from './read.ts';
import { events, type Session } from './session.ts';
import { COUNTS, surfaces } from './surfaces.ts';

/** A sentence of one place that is not true, or that nobody wrote a row for. */
export interface Found extends False {
  surface: string;
  where: string;
  text: string;
}

/** The name of a fault, which begins with the block of `surfaces.ts` that it shows in. */
export const kindOf = ({ surface, why, row }: Pick<Found, 'surface' | 'why' | 'row'>) =>
  `${surface}: ${why} | ${row}`;

/** Everything that is wrong with what Salidium says about one session. */
export async function find(session: Session, slow: boolean) {
  const { said, counted, report } = await surfaces(events(session), slow);
  const reader = new Reader(session);
  const wrong: Found[] = [];
  const unread: { where: string; line: string }[] = [];
  for (const { surface, where, text } of said) {
    const reading = reader.read(text);
    for (const one of reading.false) wrong.push({ ...one, surface, where, text });
    for (const line of reading.unread) unread.push({ where, line });
  }
  for (const { surface, where, numbers } of counted)
    for (const what of COUNTS) {
      const said = numbers[what];
      if (said === undefined || said === report[what]) continue;
      wrong.push({
        row: where,
        why: `has another number of ${what} files than the report`,
        group: 'disagree',
        sentence: `${said}, and the report has ${report[what]}`,
        surface,
        where,
        text: '',
      });
    }
  return { wrong, unread };
}

/** A file is only removed when the session made it. */
const possible = ({ steps }: Session) =>
  steps.every((step, i) => step.do !== 'remove' || steps.findIndex((one) => one.do === 'make') < i);

/** The smallest session that still shows a kind, found by leaving out one thing after another. */
export async function shrink(session: Session, kind: string, slow: boolean): Promise<Session> {
  const shows = async (smaller: Session) =>
    possible(smaller) && (await find(smaller, slow)).wrong.some((one) => kindOf(one) === kind);
  let least = session;
  for (let i = least.steps.length - 1; i >= 0; i -= 1) {
    const steps = least.steps.filter((_, at) => at !== i);
    if (await shows({ ...least, steps })) {
      least = { ...least, steps };
      i = least.steps.length;
    }
  }
  const listed = least.steps.some((step) => step.do === 'listed' || step.do === 'shared');
  for (const simpler of [{ end: 'idle' }, { codes: true }, { lists: listed }] as const)
    if (await shows({ ...least, ...simpler })) least = { ...least, ...simpler };
  return least;
}
