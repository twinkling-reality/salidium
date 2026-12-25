import { type PageTurn, ROW_VERSION, type SessionPage, type SessionRow } from '@salidium/protocol';
import { WORKING_STALE_MS } from '../projections/summarizeSession.ts';
import {
  blocks,
  cut,
  lastTitle,
  opening,
  parts,
  plain,
  questions,
  sentences,
} from './answerText.ts';
import { short } from './today.ts';

/** The groups of the list in their order. `day` stands for one group for each day. */
export const ROW_GROUPS = [
  'waiting',
  'holds',
  'unanswered',
  'red',
  'behindRun',
  'atWork',
  'day',
  'blank',
] as const;
export type RowGroup = (typeof ROW_GROUPS)[number];

/**
 * Where a row stands: the first thing in it that waits for the person decides. `last`: the time of
 * the last entry. An agent of which nothing came for 15 minutes is not called at work any more.
 */
export function rowGroup(row: SessionRow, last: string | undefined, now: number): RowGroup {
  if (row.state === 'waits') return 'waiting';
  if (row.state === 'blank') return 'blank';
  if (row.state === 'works' && last && now - Date.parse(last) <= WORKING_STALE_MS) return 'atWork';
  if (row.questions) return 'holds';
  if (row.state === 'ended') return 'unanswered';
  if (row.run?.end === 'failed') return 'red';
  return row.late ? 'behindRun' : 'day';
}

/** A row stays small, so its quoted words are cut. */
const LINE = 150;
const line = (text: string) => cut(plain(text).replace(/\s+/g, ' ').trim(), LINE);
const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);

/** The last answer with what was added to it, as it stands on the page. */
const answerOf = ({ answer, later }: PageTurn) =>
  [answer, ...later].flatMap((one) => (one ? blocks(one) : []));

/** What another agent answered: its first sentence, and how many points it lists. */
function heardIn({ heard }: PageTurn): Pick<SessionRow, 'asked'> {
  if (!heard) return {};
  const list = blocks({ text: heard.text });
  const words = list.find((one) => one.kind === 'text') ?? list[0];
  const said = words && 'text' in words ? words.text : heard.text;
  const [first = ''] = sentences(plain(said).replace(/\s+/g, ' ').trim());
  return {
    asked: { first: cut(first, LINE), points: list.filter((one) => one.kind === 'item').length },
  };
}

/** The first check in the list after whose last run something changed, with two names. */
function lateIn({ facts, files }: SessionPage): Pick<SessionRow, 'late'> {
  const run = facts.runs.find((one) => {
    const after = facts.after[one.late];
    return after?.changed.some(({ kind }) => kind === 'code');
  });
  const after = run && facts.after[run.late];
  if (!run || !after) return {};
  const changed = after.changed.toSorted(
    (a, b) => Number(a.kind === 'text') - Number(b.kind === 'text'),
  );
  const all = changed.length + (after.more ?? 0);
  return {
    late: {
      names: changed.slice(0, 2).map(({ path, kind }) => ({ name: nameOf(path), kind })),
      more: Math.max(0, all - 2),
      check: cut(run.check, 60),
      ...(changed.every(({ gone }) => gone) && files.list.length ? { gone: true as const } : {}),
    },
  };
}

/** The row of a session, out of its page and of nothing else, so that the two never differ. */
export function rowOf(page: SessionPage): SessionRow {
  const { facts, state, requests, waits, name, first } = page;
  const last = page.turns.at(-1);
  const answer = last && state === 'answered' ? answerOf(last) : [];
  const asked = questions(answer);
  const title = asked.length ? undefined : lastTitle(parts(answer));
  const isBlank =
    !page.way.steps &&
    !page.files.sum.files &&
    !page.turns.some((turn) => turn.asked || turn.answer || turn.spoke || turn.added.length);
  const [run] = facts.runs;
  const [started] = facts.started;
  const [apart] = facts.apart;
  return {
    v: ROW_VERSION,
    ...(name ? { name: cut(name, LINE) } : {}),
    ...(first ? { first: cut(first, LINE) } : {}),
    ...(requests > 1 && last?.asked ? { latest: line(opening(last.asked.text)) } : {}),
    requests,
    state: isBlank ? 'blank' : state,
    ...(waits
      ? {
          waits: {
            for: waits.for,
            since: waits.since,
            ...(waits.words ? { words: line(waits.words) } : {}),
            ...(waits.more ? { more: waits.more } : {}),
          },
        }
      : {}),
    ...(asked.length
      ? { questions: { list: asked.slice(0, 2).map(line), more: Math.max(0, asked.length - 2) } }
      : {}),
    ...(last?.end
      ? { end: { ...last.end, ...(last.end.error ? { error: line(last.end.error) } : {}) } }
      : {}),
    ...(title ? { ends: { title: cut(title.text, 80), points: title.points } } : {}),
    known: facts.known,
    ...(run ? { run: { ...short(run), command: cut(run.command, 120) } } : {}),
    more: Math.max(0, facts.runs.length - 1) + facts.more,
    ...(!run && started ? { started: { label: cut(started.label, 60), at: started.at } } : {}),
    ...(!run && !started && apart ? { apart } : {}),
    ...lateIn(page),
    ...(last ? heardIn(last) : {}),
  };
}
