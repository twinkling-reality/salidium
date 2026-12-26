import type { CheckSessionResult } from '../../packages/cli/src/commands/checkSession.ts';
import { checkText } from '../../packages/cli/src/commands/checkText.ts';
import { pageText } from '../../packages/cli/src/pageText.ts';
import {
  copiedCommands,
  copiedFailure,
  copiedForAgent,
  copiedRecord,
  LABELS,
  near,
  pageOf,
  readOutputs,
  recordedLines,
  requestsOf,
  rowGroup,
  rowOf,
  runGroups,
  type Say,
  toldIn,
  wayOf,
  wordsIn,
} from '../../packages/core/src/facts/index.ts';
import { applyEvent, createInitialState } from '../../packages/core/src/index.ts';
import type { SessionPage } from '../../packages/protocol/src/index.ts';
import { changedAgain, type Fault, linesBelow, type Seen, stepsOn } from './pageJudge.ts';
import { faultsIn } from './pageRows.ts';
import { PageTruth } from './pageTruth.ts';
import { ASKED, ASKED_AGAIN, FAILED, record, SAID } from './record.ts';
import { CWD, type Session } from './session.ts';

/*
 * The page of a session, the row of the list, the steps, the terminal and the tool for agents. Each
 * sentence of `words.ts` goes through `noting`, so that what is judged is what its readers get.
 */

/** What another agent answered about the last request. */
const HEARD =
  'I found two open points.\n\n- The build was not run.\n- The readme has the old number.';
const heardAt = (now: number) => ({
  ...{ at: new Date(now).toISOString(), seq: 1, seconds: 60, program: 'Claude Code', model: '' },
  text: HEARD,
});

/** A sentence, with the function of `words.ts` that made it and out of what. */
interface Sentence {
  name: keyof Say;
  text: string;
  from: readonly unknown[];
}
interface PageFault extends Fault {
  sentence: Sentence;
  /** What is counted: why it is not true, and which function said it. */
  kind: string;
}

type Made = string | undefined | ReadonlyArray<string | { text: string }>;
/** Several notes are sentences of their own. The pieces of a line are one text. */
const textsOf = (name: string, made: Made): string[] => {
  if (typeof made === 'string' || !made) return made ? [made] : [];
  const texts = made.map((one) => (typeof one === 'string' ? one : one.text));
  if (name === 'notes' || name === 'seen' || name === 'help') return texts;
  return texts.length ? [texts.join(name === 'results' ? ', ' : '')] : [];
};

/** The same functions, and what they say is noted once. */
function noting(say: Say, sentences: Sentence[]): Say {
  const noted = Object.entries(say).map(([key, make]) => {
    const name = key as keyof Say;
    const other = (...from: unknown[]) => {
      const made = (make as (...from: unknown[]) => Made)(...from);
      for (const text of textsOf(name, made))
        if (
          !sentences.some(
            (one) =>
              one.name === name && one.text === text && one.from.every((it, i) => it === from[i]),
          )
        )
          sentences.push({ name, text, from });
      return made;
    };
    return [name, other];
  });
  return Object.fromEntries(noted) as Say;
}

const NOTES = ['among', 'sum', 'partly', 'part', 'broke', 'conflict', 'place'] as const;

/** What the page of the interface shows besides the lines that every reader has. */
function onPage(say: Say, seen: Seen): void {
  const { page } = seen;
  const { facts, files, turns } = page;
  const shown = say.shown(page);
  const isWorking = page.state === 'works';
  const last = turns.at(-1);
  for (const turn of turns) say.asked(page, turn);
  if (last?.at) say.day(last.at);
  if (last) say.nth(page, last);
  if (last?.heard) {
    say.came(last);
    say.limit(last);
  }
  say.there(page);
  say.waits(page);
  if (!(say.paused(page, shown) ?? say.works(page)) && last?.end && page.state !== 'waits') {
    say.silent(last);
    say.ended(page, last);
  }
  say.unseen(page);
  say.way(page);
  const groups = runGroups(say, page);
  for (const run of facts.runs) {
    const isLarge = !run.among && (run.counts !== undefined || run.end === 'failed');
    if (isLarge) say.results(run);
    if (!run.among && (!isLarge || run.end === 'unknown'))
      say.result({ ...run, counts: undefined });
    for (const test of run.failed ?? []) say.reason(run, test, shown);
    say.output(run);
    // Each note alone, as a reader may ask for it.
    for (const name of NOTES) say[name](run);
    say.why(page, run);
    say.whyShort(run, isWorking);
    if (run.end === 'failed') copiedFailure(say, page, run);
  }
  for (const one of [...groups.shown, ...groups.rest, groups.all]) {
    if (!one) continue;
    linesBelow(say, page, one);
    say.held(one.after);
  }
  copiedCommands(say, facts);
  for (const file of files.list) {
    if (!say.late(file)) say.earlier(files.list);
    say.newOrGone(file);
    say.putBack(file);
    say.lines(file);
    say.lastOf(file);
    if (!say.withheld(file)) say.noLines(file);
  }
  say.perhaps(files.perhaps, false);
  say.shared(files.shared, false);
  say.wrote(files.wrote, false);
  for (const one of files.wrote) if (one.times > 1) say.times(one);
  for (const turn of turns.slice(0, -1)) {
    const { did } = turn;
    for (const run of did.runs) say.brief(run, false, say.shownOver(turn));
    if (say.files(did.files)) say.lines(did.files, true);
    for (const commit of did.commits) say.commit(commit, say.shownOver(turn));
    say.silent(turn);
    say.ended(page, turn);
  }
  for (const step of stepsOn(seen)) {
    const { runs, exit, ...others } = step;
    say.clock(step.at);
    const later = changedAgain(page, step);
    if (later) say.earlierLines(later);
    say.how(step, isWorking);
    for (const run of runs) say.brief(run, isWorking, say.shownAt(step));
    say.seen({ ...others, runs: [], ...(runs.length ? {} : { exit }) });
  }
}

function inList(say: Say, { page, row }: Seen, now: number): void {
  const last = page.last ?? '';
  const group = rowGroup(row, page.last, now);
  // Over the others stands their day.
  if (group !== 'day' && group !== 'blank') say.group(group);
  if (page.last) say.listed(page.last, now);
  say.needs(row);
  say.rowEnded(row, last);
  say.fact(row, last);
  say.changedAfter(row);
  say.latest(row);
  say.ends(row);
  say.open(row);
}

/** `check-session` without a reason for its exit code. Those reasons are no sentences of the page. */
const NOTHING_FOUND = {
  sessionId: 'made-up',
  counts: {},
  delta: { label: 'since then', newlyExposedCallers: [], verificationTransitions: [] },
  unverifiedFiles: [],
  openFailures: [],
} as unknown as CheckSessionResult;

const inOneLine = (text: string) => text.replace(/[\s\u00a0]+/g, ' ').trim();

const optionsAt = (now: number) => ({
  now,
  zone: 'UTC',
  outcome: { drift: 'Exit code 2', none: 'Exit code 0' },
});
/** What the terminal, the tool for agents and the copies print of a session. */
const textsFor = ({ page, say }: Seen, now: number) => [
  pageText(page, optionsAt(now)),
  checkText(page, NOTHING_FOUND, optionsAt(now)),
  copiedRecord(say, page),
  copiedForAgent(say, page),
];

/**
 * What these texts have beside the sentences that were judged, the lines of the page and the words of
 * the person and of the agent. It should be nothing.
 */
function strangers(
  { page, truth }: Seen,
  texts: readonly string[],
  sentences: readonly Sentence[],
  lines: readonly string[],
): string[] {
  const known = [
    ...lines,
    ...sentences.map(({ text }) => text),
    ...page.files.list.map(({ path }) => path),
    ...checkText(undefined, NOTHING_FOUND, optionsAt(0)).split('\n'),
    ...truth.session.steps.flatMap((step) => (step.do === 'say' ? step.text : [])),
    ...[ASKED, ASKED_AGAIN, SAID, FAILED, HEARD, LABELS.files, `${page.project}: `],
    page.waits?.command ?? '',
    page.waits?.words ?? '',
  ]
    // What is quoted behind a sentence stands there after a colon.
    .map((text) => inOneLine(text).replace(/\.$/, ''))
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  return texts.flatMap((text) => {
    const rest = known.reduce((rest, one) => rest.replaceAll(one, '\n'), inOneLine(text));
    return rest.split('\n').filter((words) => /\w/.test(words));
  });
}

type Pieces = ReadonlyArray<string | undefined>;
/**
 * What has to stand in these texts right behind one another: a result behind its own command and its
 * own time, the files behind the line that is about them, and each fact under its own name.
 */
function rowsOf({ page, say, groups }: Seen): Pieces[] {
  const { facts, files, way } = page;
  const shown = say.shown(page);
  const below = (group: Parameters<typeof linesBelow>[2]) =>
    linesBelow(say, page, group).map(({ text, files, commands }): Pieces => {
      const names = files?.filter((path) => !path.startsWith('/')) ?? commands;
      return text ? [text, ...(names?.map((name) => near(name, page)) ?? [])] : [];
    });
  // Of the readers of a page the last one gets every run.
  const { shown: all = [], all: common } = groups.at(-1) ?? {};
  const under = (label: string, ...pieces: Pieces) =>
    pieces.some(Boolean) ? [label, ...pieces] : [];
  return [
    ...all.flatMap((group) => [
      ...group.sets.map(({ runs, notes, quiet }) => [
        ...runs.flatMap((run) => [
          ...[run.command, say.moment(run.at, shown), say.result(run)],
          ...(quiet ? [] : say.notes(page, run)),
          ...(run.failed?.map((test) => say.copyTest(test)) ?? []),
          say.again(run, shown),
        ]),
        ...notes,
      ]),
      ...below(group),
    ]),
    ...(common ? [common.notes, ...below(common)] : []),
    ...facts.numbers.map(({ path, before, now }) => [
      ...[path, say.line('before'), before, say.line('after'), now],
    ]),
    ...facts.started.map((one) => [one.label, say.started(page, one)]),
    under(
      LABELS.changed,
      ...[say.files(files.sum), say.lines(files.sum, true) ?? say.noFiles(page)],
      ...[say.folder(files), say.passed(files), say.outside(files), say.maybe(files)],
    ),
    under(
      ...[LABELS.git, say.branch(page), say.commits(page), say.behind(facts), say.leftOut(facts)],
      say.pushed(page),
    ),
    under(LABELS.steps, way.steps ? String(way.steps) : undefined),
  ];
}
/** Without what stands between two pieces, and between their words. */
const bare = (text: string) => text.replace(/[\s\u00a0:,.]+/g, '');
/** The rows that one of these texts does not have as they are. */
export const misplacedIn = (texts: readonly string[], rows: readonly Pieces[]): string[] => {
  const all = texts.map(bare);
  return rows
    .map((pieces) => pieces.filter(Boolean).join(' '))
    .filter((row) => all.some((text) => !text.includes(bare(row))));
};

export interface Judged {
  seen: Seen;
  sentences: readonly Sentence[];
  faults: readonly PageFault[];
  /** Words of the terminal, the tool for agents and the copies that no sentence of the page has. */
  strangers: readonly string[];
  /** What these leave out of a page, or show beside something else. */
  misplaced: readonly string[];
}
/** A page that says or knows something else, to try whether its readers are seen to miss it. */
export interface Change {
  say?: (say: Say) => Partial<Say>;
  page?: (page: SessionPage) => SessionPage;
}

export function judged(session: Session, change: Change = {}): Judged {
  const recorded = record(session);
  const { events, others, paused, now } = recorded;
  const state = createInitialState({
    sessionId: events[0]?.sessionId ?? '',
    provider: events[0]?.source.provider ?? '',
    providerSessionId: 'made-up',
    cwd: CWD,
  });
  for (const event of events) applyEvent(state, event);
  const told = { ...toldIn(events), ...(paused ? { pausedSince: paused } : {}) };
  readOutputs(state, told, (seq) => events.filter((event) => event.seq === seq));
  // Another agent can be asked about a session of Claude Code, and here it always was.
  const isAsked = session.program === 'claude-code';
  const ask = { can: isAsked ? 'start' : 'copy' } as const;
  const requests = requestsOf(state, told).map(({ id }) => id);
  const heard = new Map(requests.slice(-1).map((id) => [id, heardAt(now)]));
  const made = pageOf(state, now, { ask, others, ...(isAsked ? { heard } : {}), ...told });
  const page = change.page?.(made) ?? made;
  const ways = requests.flatMap((id) => wayOf(state, events, told, id) ?? []);
  const words = wordsIn('UTC', now);
  const plain = { ...words, ...change.say?.(words) };
  const truth = new PageTruth(session, recorded);
  const groups = [runGroups(plain, page), runGroups(plain, page, Number.POSITIVE_INFINITY)];
  const seen: Seen = { truth, page, row: rowOf(page), ways, groups, say: plain };

  const sentences: Sentence[] = [];
  const say = noting(plain, sentences);
  const lines = recordedLines(say, page);
  copiedForAgent(say, page);
  onPage(say, seen);
  inList(say, seen, now);

  const faults = sentences.flatMap((sentence) => {
    const found = new Map<string, PageFault>();
    for (const fault of faultsIn(seen, sentence)) {
      const kind = `${fault.why} | ${sentence.name}`;
      found.set(kind, { ...fault, sentence, kind });
    }
    return [...found.values()];
  });
  // The terminal makes its own sentences, so a changed one is judged without these texts.
  if (change.say) return { seen, sentences, faults, strangers: [], misplaced: [] };
  const texts = textsFor(seen, now);
  const failures = page.facts.runs.filter((run) => run.end === 'failed');
  return {
    ...{ seen, sentences, faults },
    strangers: strangers(seen, texts, sentences, lines),
    misplaced: [
      ...misplacedIn(texts, rowsOf(seen)),
      ...failures.flatMap((run) =>
        misplacedIn(
          [copiedFailure(plain, page, run)],
          [[plain.copyFailed(page, run), run.command, plain.result(run)]],
        ),
      ),
    ],
  };
}
