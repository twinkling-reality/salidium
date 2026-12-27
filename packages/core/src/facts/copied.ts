import type {
  After,
  Facts,
  OtherChange,
  OtherSum,
  PageTurn,
  Run,
  SessionPage,
} from '@salidium/protocol';
import { inOneLine, isAbsolute, near, visible } from './answerText.ts';
import { gotNoTurn, type RunGroup, runGroups } from './runGroups.ts';
import { isOfCommand, LABELS, reportOf, type Say, type Sentence, textOf } from './words.ts';

// What a press copies: quoted words, recorded facts and the sentences of words.ts, nothing else.
// No hidden sign gets into it, and no recorded name or command can look like a line of its own.

const paragraphs = (list: ReadonlyArray<string | undefined>) =>
  visible(list.filter(Boolean).join('\n\n'));

const list = (texts: ReadonlyArray<string | undefined>) => texts.filter(Boolean).join('\n');

/**
 * A failed run: where and when, its command, its numbers with all that limits them, the failed tests
 * and what was printed. The first line names the folder of a check already, and of a command the one
 * in which it began.
 */
export function copiedFailure(say: Say, page: SessionPage, run: Run): string {
  const printed = say.copyText(run);
  const isNamed = !isOfCommand(run) || run.began?.name === run.where?.name;
  const notes = say.notes(page, run).filter((note) => !isNamed || note !== say.place(run));
  return paragraphs([
    say.copyFailed(page, run),
    run.command,
    list([say.result(run), ...notes, say.again(run, say.shownAt(run))]),
    run.failed?.map((one) => say.copyTest(one)).join('\n'),
    printed && `${printed}\n${run.printed?.text}`,
  ]);
}

/** Whether what came later can change the result of a run. A text for people cannot. */
const isOutdated = ({ changed, perhaps, shared = [], wrote }: After) =>
  perhaps.length + shared.length + wrote.length > 0 || changed.some(({ kind }) => kind === 'code');

/**
 * What a press copies to run again all checks after which something changed, and what the press is
 * called. It holds those whose command is known, and a command that holds several of them once. Among
 * several, one that is more than its check stands in brackets, so that the next begins in the folder
 * of the session too.
 */
export function copiedCommands(
  say: Say,
  { runs, after }: Facts,
): { label: Sentence; text: string } | undefined {
  const isLate = (run: Run) => {
    const later = after[run.after];
    return later !== undefined && isOutdated(later);
  };
  // What changed after a run changed after the checks before it too, also after one without a turn.
  const outdated = runs.filter(
    (run) => isLate(run) || (gotNoTurn(run) && runs.some((one) => isLate(one) && run.at <= one.at)),
  );
  const known = outdated.flatMap(({ rerun, command, step }) =>
    rerun ? [{ ...rerun, step, isAlone: !rerun.entire && rerun.command === command }] : [],
  );
  // Each begins where its command does, so the longest of a step runs the checks of the others too.
  const isIn = (one: (typeof known)[number], other: (typeof known)[number]) =>
    one.step !== undefined &&
    one.step === other.step &&
    one.command.length < other.command.length &&
    other.command.startsWith(one.command);
  const texts = new Map(
    known
      .filter((one) => !known.some((other) => isIn(one, other)))
      .map(({ command, isAlone }) => [command, isAlone]),
  );
  if (!texts.size) return undefined;
  const label = say.repeat({
    commands: texts.size,
    checks: outdated.length,
    some: known.length,
    entire: known.some(({ entire }) => entire),
    oldest: outdated.length < runs.length,
  });
  const text = [...texts].map(([command, isAlone]) =>
    isAlone || texts.size === 1 ? command : `(\n${command}\n)`,
  );
  return { label, text: text.join('\n') };
}

/** What stands of other sessions after a run, or without any. */
interface Theirs {
  others: readonly OtherChange[];
  otherSum?: OtherSum;
  less?: { others?: number };
}

/** The recorded facts as lines, in the order in which they stand on the page. */
export function recordedLines(say: Say, page: SessionPage): string[] {
  const { facts, files } = page;
  const shown = say.shown(page);
  // Some of them are whole sentences, and names follow.
  const named = (title: string | undefined, names: readonly string[], more?: string) =>
    title
      ? [
          `${title.replace(/\.$/, '')}: ${[...names.map(inOneLine), ...(more ? [more] : [])].join(', ')}`,
        ]
      : [];
  const ended = (text: string | undefined) => text && `${text}.`;
  // Another agent gets these lines too. Of other work it learns no name, and only files of this folder.
  const theirs = ({ others, otherSum, less }: Theirs, since?: string) => {
    const inside = others.map((one) => one.path).filter((path) => !isAbsolute(path));
    const more = (less?.others ?? 0) + others.length - inside.length;
    return named(
      say.other(others, shown, otherSum, since),
      inside,
      inside.length ? say.andMore(more, 'file') : say.many(more, 'file'),
    );
  };
  const andMore = (...rest: Parameters<Say['andMore']>) =>
    [say.andMore(...rest)].flatMap((text) => text ?? []);
  const run = (one: Run, quiet: boolean) => [
    `${inOneLine(one.command)}, ${say.moment(one.at, shown)}: ${say.result(one)}`,
    ...(quiet ? [] : say.notes(page, one)),
    // What a test printed is set in, so that it does not look like a line of its own.
    ...(one.failed ?? []).flatMap((test) =>
      say
        .copyTest(test)
        .split('\n')
        .map((line, at) => (at ? `  ${line}` : line)),
    ),
    ...[say.again(one, shown)].flatMap((text) => text ?? []),
  ];
  const later = ({ after, since }: Pick<RunGroup, 'after' | 'since'>) => [
    ...named(
      say.after(after, since),
      after.changed.filter((one) => !one.gone).map((one) => one.path),
      say.andMore(after.more ?? 0, 'file'),
    ),
    ...named(
      say.gone(after, since),
      after.changed.filter((one) => one.gone).map((one) => one.path),
    ),
    ...named(
      say.perhaps(after.perhaps, true, since),
      after.perhaps,
      say.andMore(after.less?.perhaps ?? 0, 'file'),
    ),
    ...named(
      say.shared(after.shared, true, since),
      after.shared ?? [],
      say.andMore(after.less?.shared ?? 0, 'file'),
    ),
    ...named(
      say.wrote(after.wrote, true, since),
      after.wrote.map((one) => near(one.what, page)),
      say.andMore(after.less?.wrote ?? 0, after.wrote.some((one) => one.tool) ? 'step' : 'command'),
    ),
    ...theirs(after, since),
    ...[say.held(after)].flatMap((text) => text ?? []),
  ];
  const group = (one: RunGroup) => [
    ...one.sets.flatMap(({ runs, notes, quiet }) => [
      ...runs.flatMap((each) => run(each, quiet)),
      ...notes,
    ]),
    ...later(one),
  ];
  const { shown: groups, all } = runGroups(say, page, Number.POSITIVE_INFINITY);
  const row = (label: string, ...values: Array<string | undefined>) => {
    const text = values.filter(Boolean).join(' ');
    return text ? [`${label}: ${text}`] : [];
  };
  return [
    say.recorded(page),
    ...facts.pauses.map((one) => say.hole(page, one)),
    ...andMore(facts.less?.pauses ?? 0, 'pause'),
    ...[say.none(facts), say.claim(facts), say.lastRun(facts)].flatMap((text) => text ?? []),
    ...groups.flatMap(group),
    ...(all ? [...all.notes, ...later(all)] : []),
    ...andMore(facts.more, 'check'),
    ...[say.lostTests(facts.lostTests)].flatMap((text) => text ?? []),
    ...facts.numbers.flatMap((one, index) => [
      ...(index ? [] : [say.numbers(facts) ?? '']),
      inOneLine(`${one.path}${one.test ? `, ${one.test}` : ''}`),
      `${say.line('before')}: ${inOneLine(one.before)}`,
      `${say.line('after')}: ${inOneLine(one.now)}`,
    ]),
    ...andMore(facts.less?.numbers ?? 0, 'number'),
    ...facts.started.map((one) => `${inOneLine(one.label)}: ${say.started(page, one)}`),
    ...andMore(facts.less?.started ?? 0, 'check'),
    ...[say.background(facts)].flatMap((text) => text ?? []),
    ...facts.apart.map((one) => say.tried(one, shown)),
    ...andMore(facts.less?.apart ?? 0, 'check'),
    ...[say.stashes(facts, shown)].flatMap((text) => text ?? []),
    ...theirs(facts),
    ...[say.uncompared(facts)].flatMap((text) => text ?? []),
    ...[say.cutOff(facts)].flatMap((text) => text ?? []),
    ...row(
      LABELS.changed,
      ended(
        [say.files(files.sum), say.lines(files.sum, true)].filter(Boolean).join(', ') || undefined,
      ) ?? say.noFiles(page),
      say.folder(files),
      say.passed(files),
      ended(say.outside(files)),
      say.maybe(files),
    ),
    ...row(
      LABELS.git,
      ...[say.branch(page), say.commits(page), say.behind(facts), say.leftOut(facts)],
      say.pushed(page),
    ),
    ...row(LABELS.steps, page.way.steps ? String(page.way.steps) : undefined),
    ...row(LABELS.plan, say.plan(facts)),
    ...row(LABELS.agent, say.agent(page)),
  ];
}

/** What was recorded, under the name of the session and the time of its last request. */
export function copiedRecord(say: Say, page: SessionPage): string {
  const last = page.turns.at(-1);
  const title = page.name ?? page.first ?? say.noRequest(undefined);
  return paragraphs([
    [inOneLine(`${page.project}: ${title}`), last && say.asked(page, last)]
      .filter(Boolean)
      .join('\n'),
    recordedLines(say, page).join('\n'),
  ]);
}

const NAMES = 40;

/** Whether the agent still works or waits, and how it ended without coming to an end, with its last words. */
function howItStands(say: Say, page: SessionPage, last: PageTurn | undefined): string[] {
  const { waits } = page;
  const quoted = (title: string | undefined, ...words: Array<string | undefined>) => {
    const text = words.filter(Boolean).join('\n');
    return title ? [text ? `${title}:\n${text}` : `${title.replace(/\.$/, '')}.`] : [];
  };
  return [
    ...quoted(say.paused(page, say.shown(page)) ?? say.works(page)),
    ...quoted(say.waits(page), waits?.words, waits?.command, waits && say.notAll(waits)),
    ...(last && !page.paused
      ? quoted(say.ended(page, last)?.replace(/\.$/, ''), last.end?.error)
      : []),
    ...(last?.spoke ? quoted(say.spoke(last), textOf(last.spoke)) : []),
  ];
}

/**
 * What another agent needs to go on: the last request, the last answer, how the first agent stands
 * and the recorded facts. It says what was recorded and orders nothing, because no rule knows what
 * is left to do.
 */
export function copiedForAgent(say: Say, page: SessionPage): string {
  const last = page.turns.at(-1);
  const { list, sum } = page.files;
  const names = list.slice(0, NAMES).map((one) => inOneLine(one.path));
  const more = say.andMore(sum.files - names.length, 'file');
  return paragraphs([
    say.forAgent(page),
    last?.asked && `${say.asked(page, last)}:\n${textOf(last.asked)}`,
    ...(last?.added.map((one) => `${say.added(last, one)}:\n${textOf(one)}`) ?? []),
    last?.answer ? `${say.answered(last)}:\n${reportOf(last)}` : last && say.silent(last),
    ...howItStands(say, page, last),
    recordedLines(say, page).join('\n'),
    names.length ? `${LABELS.files}:\n${[...names, ...(more ? [more] : [])].join('\n')}` : '',
  ]);
}
