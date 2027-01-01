import {
  type Facts,
  type PageTurn,
  ROW_VERSION,
  type Run,
  type RunFolder,
  type SessionPage,
  type SessionRow,
  type ShortRun,
} from '@salidium/protocol';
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
import { folderAmong, mayBeOfAnother } from './runsOf.ts';
import { bytesOf } from './size.ts';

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

/** An agent of which nothing came for so long is not called at work any more, as in the daemon. */
export const SILENT_AFTER_MS = 15 * 60_000;

/**
 * A command that failed perhaps in a step that is no check is no failed check. A run that printed
 * failed tests is one, also when it did not come to its end, unless another step may have printed them.
 */
const hasFailed = ({ end, amongStep, broke, counts, conflict, why }: ShortRun) =>
  broke === 'check' ||
  (end === 'failed' && !amongStep) ||
  (end === 'unknown' && Boolean(counts?.failed) && !conflict && !mayBeOfAnother(why));

/** What an older session leaves open stands in its row, and the row in its day. */
const RECENT_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Where a row stands: the first thing in it that waits for the person decides. `last`: the time of
 * the last entry.
 */
export function rowGroup(row: SessionRow, last: string | undefined, now: number): RowGroup {
  if (row.state === 'waits') return 'waiting';
  if (row.state === 'blank') return 'blank';
  const past = last ? now - Date.parse(last) : Number.POSITIVE_INFINITY;
  if (row.state === 'works' && past <= SILENT_AFTER_MS) return 'atWork';
  if (past > RECENT_MS) return 'day';
  if (row.questions) return 'holds';
  if (row.state === 'ended') return 'unanswered';
  if (row.run && hasFailed(row.run)) return 'red';
  return row.late ? 'behindRun' : 'day';
}

/** A row has at most so many bytes. Its quoted words get shorter until it does. */
const ROW = 1_536;
const LONGEST = [150, 80, 40] as const;
type Cut = (text: string) => string;

const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);
const oneLine = (text: string) => plain(text).replace(/\s+/g, ' ').trim();

type Started = NonNullable<SessionRow['started']>;
const startedIn = ({ label, at, called, left, paused }: Started): Started => ({
  ...{ label: cut(label, 60), at },
  ...(called ? { called } : {}),
  ...(left ? { left } : {}),
  ...(paused ? { paused } : {}),
});

/** Nothing. A field that a value has and its type does not makes this an error. */
type NoMore<Value, As> = Record<Exclude<keyof Value, keyof As>, never>;

/**
 * A run without what only the page shows of it. A new field of `Run` does not compile here until it
 * is left out by its name or stands in `ShortRun`, where a line has to say it.
 */
function shortOf(run: Run): ShortRun {
  const { step, raw, began, branch, rerun, failed, printed, after, ...short } = run;
  const one: NoMore<typeof short, ShortRun> & ShortRun = short;
  return one;
}

/** The same with shorter names. */
function short(run: Run, cutOff: Cut): ShortRun {
  const one = shortOf(run);
  const { among, where } = one;
  const command = cutOff(one.command);
  return {
    ...one,
    check: cutOff(one.check),
    command,
    ...(among ? { among: among.map((name) => cut(name, 40)) } : {}),
    ...(where ? { where: { ...where, name: cut(where.name, 40) } } : {}),
    ...(command !== one.command ? { half: true } : {}),
  };
}

/** The last answer with what was added to it, as it stands on the page. */
const answerOf = ({ answer, later }: PageTurn) =>
  [answer, ...later].flatMap((one) => (one ? blocks(one) : []));

/** What another agent answered: its first sentence, and how many points it lists. */
function heardIn({ heard }: PageTurn, cutOff: Cut): Pick<SessionRow, 'asked'> {
  if (!heard) return {};
  const list = blocks({ text: heard.text });
  const words = list.find((one) => one.kind === 'text') ?? list[0];
  const said = words && 'text' in words ? words.text : heard.text;
  const [first = ''] = sentences(oneLine(said));
  return {
    asked: { first: cutOff(first), points: list.filter((one) => one.kind === 'item').length },
  };
}

/** The first check in the list after whose last result something changed, with two names. */
function lateIn({ facts, files }: SessionPage): Pick<SessionRow, 'late'> {
  const run = facts.runs.find((one) => {
    const after = facts.after[one.after];
    return after?.changed.some(({ kind }) => kind === 'code');
  });
  const after = run && facts.after[run.after];
  if (!run || !after) return {};
  const { changed, more = 0 } = after;
  const first = changed.find(({ kind }) => kind === 'code');
  // It is the first run after which this file changed. The file knows the folder also of a run that
  // stands for checks in several folders, and names none itself.
  const own = files.list.find(({ path }) => path === first?.path);
  const where = own ? own.lateWhere : folderAmong(facts.runs, run);
  const gone = changed.filter((one) => one.gone).length;
  const back = changed.filter((one) => one.back).length;
  const lost = changed.filter((one) => one.lost).length;
  const order = changed.toSorted((a, b) => Number(a.kind === 'text') - Number(b.kind === 'text'));
  const hadResult =
    !run.why ||
    run.why === 'tests-only' ||
    run.why === 'failure-shared' ||
    (Boolean(run.counts?.failed) && !mayBeOfAnother(run.why));
  return {
    late: {
      names: order.slice(0, 2).map(({ path, kind }) => ({ name: cut(nameOf(path), 60), kind })),
      more: Math.max(0, changed.length + more - 2),
      check: cut(run.check, 60),
      ...(where ? { where: { ...where, name: cut(where.name, 40) } } : {}),
      ...(run.runs ? { runs: run.runs } : {}),
      ...(hadResult && (run.again || run.later) ? { again: true } : {}),
      ...(own?.lateApart ? { apart: true } : {}),
      ...(back ? { back: !more && back === changed.length ? 'all' : 'some' } : {}),
      ...(lost ? { lost: lost === back ? 'all' : 'some' } : {}),
      ...(gone ? { gone: !more && gone === changed.length ? 'all' : 'some' } : {}),
    },
  };
}

/**
 * Whether files may have changed after the run that stands in the row. Its page says which, and names
 * the pauses of Salidium, which alone are no doubt here.
 */
function mayBeLate({ facts }: SessionPage): Pick<SessionRow, 'perhaps'> {
  const after = facts.after[facts.runs[0]?.after ?? -1];
  if (!after || after.changed.some(({ kind }) => kind === 'code')) return {};
  const { perhaps, shared = [], wrote } = after;
  return perhaps.length || shared.length || wrote.length ? { perhaps: true } : {};
}

function rowWith(page: SessionPage, cutOff: Cut): SessionRow {
  const { facts, files, state, requests, waits, name, first } = page;
  const last = page.turns.at(-1);
  const answer = last && state === 'answered' ? answerOf(last) : [];
  const asked = questions(answer);
  const title = asked.length ? undefined : lastTitle(parts(answer));
  const isBlank =
    !page.way.steps &&
    !files.sum.files &&
    !page.turns.some((turn) => turn.asked || turn.answer || turn.spoke || turn.added.length);
  const [run] = facts.runs;
  // The run itself tells of a later one of its check, and after an earlier one it ended.
  const sameWhere = (a: RunFolder | undefined, b: RunFolder | undefined) =>
    a?.name === b?.name && a?.inside === b?.inside && a?.several === b?.several;
  const isTold = ({ label, at, where }: Facts['started'][number]) =>
    label === run?.check &&
    (run.later !== undefined || (sameWhere(where, run.where) && at < run.at));
  // A failure is no good news that something could limit, and at work nothing is at its end.
  const started = facts.started.find(
    (one) => !run || (state !== 'works' && !hasFailed(run) && !isTold(one)),
  );
  const [apart] = facts.apart;
  const { files: beyond = 0, own = [], trees } = files.outside ?? {};
  const others = beyond - own.reduce((sum, one) => sum + one.files, 0) - (trees?.perhaps ?? 0);
  const line = (text: string) => cutOff(oneLine(text));
  return {
    v: ROW_VERSION,
    ...(name ? { name: cutOff(name) } : {}),
    ...(first ? { first: cutOff(first) } : {}),
    ...(page.branch ? { branch: page.branch } : {}),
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
    ...(run ? { run: short(run, cutOff) } : {}),
    more: Math.max(0, facts.runs.length - 1) + facts.more,
    ...(started ? { started: startedIn(started) } : {}),
    ...(facts.lostTests?.length ? { lostTests: facts.lostTests } : {}),
    ...(!run && !started && apart ? { apart } : {}),
    ...lateIn(page),
    ...mayBeLate(page),
    ...(others && !files.sum.files ? { outside: others } : {}),
    ...(own.length && !others && !files.sum.files ? { own } : {}),
    ...(last ? heardIn(last, cutOff) : {}),
  };
}

/** The row of a session, out of its page and of nothing else, so that the two never differ. */
export function rowOf(page: SessionPage): SessionRow {
  const [longest, ...shorter] = LONGEST;
  const cutTo = (most: number) => rowWith(page, (text) => cut(text, most));
  let row = cutTo(longest);
  for (const most of shorter) if (bytesOf(JSON.stringify(row)) > ROW) row = cutTo(most);
  return row;
}
