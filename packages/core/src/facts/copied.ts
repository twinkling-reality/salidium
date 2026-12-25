import type { After, OtherChange, Run, SessionPage } from '@salidium/protocol';
import { inOneLine, near, visible } from './answerText.ts';
import { LABELS, reportOf, runGroups, type Say, type Sentence, textOf } from './words.ts';

// What a press copies: quoted words, recorded facts and the sentences of words.ts, nothing else.
// No hidden sign gets into it, and no recorded name or command can look like a line of its own.

const paragraphs = (list: ReadonlyArray<string | undefined>) =>
  visible(list.filter(Boolean).join('\n\n'));

const list = (texts: ReadonlyArray<string | undefined>) => texts.filter(Boolean).join('\n');

/**
 * A failed run: where and when, its command, its numbers with all that limits them, the failed tests
 * and what was printed. The first line names the folder already.
 */
export function copiedFailure(say: Say, page: SessionPage, run: Run): string {
  const printed = say.copyText(run);
  const notes = say.notes(page, run).filter((note) => note !== say.place(run));
  return paragraphs([
    say.copyFailed(page, run),
    run.command,
    list([say.result(run), ...notes, say.again(run, say.shownAt(run))]),
    run.failed?.map((one) => say.copyTest(one)).join('\n'),
    printed && `${printed}\n${run.printed?.text}`,
  ]);
}

/**
 * What a press copies to run the checks of one group again, and what the press is called. It holds
 * those whose command is known. An entire command runs all of its checks. Among several, one that is
 * more than its check stands in brackets, so that the next begins in the folder of the session too.
 */
export function copiedCommands(
  say: Say,
  { runs, after }: ReturnType<typeof runGroups>[number],
): { label: Sentence; text: string } | undefined {
  const known = runs.filter(({ rerun }) => rerun);
  const entire = new Set(known.flatMap(({ rerun, step }) => (rerun?.entire && step ? [step] : [])));
  const texts = new Map<string, boolean>();
  for (const { rerun, command, step } of known)
    if (rerun && (rerun.entire || !entire.has(step ?? '')))
      texts.set(rerun.command, !rerun.entire && rerun.command === command);
  const label = say.repeat(after, {
    entire: known.some(({ rerun }) => rerun?.entire),
    some: known.length,
    checks: runs.length,
  });
  if (!label || !texts.size) return undefined;
  const text = [...texts].map(([command, isAlone]) =>
    isAlone || texts.size === 1 ? command : `(\n${command}\n)`,
  );
  return { label, text: text.join('\n') };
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
  const theirs = (list: readonly OtherChange[]) =>
    named(
      say.other(list, shown),
      list.map((one) => one.path),
    );
  const run = (one: Run) => [
    `${inOneLine(one.command)}, ${say.moment(one.at, shown)}: ${say.result(one)}`,
    ...say.notes(page, one),
    ...(one.failed ?? []).flatMap((test) => say.copyTest(test).split('\n')),
    ...[say.again(one, shown)].flatMap((text) => text ?? []),
  ];
  const later = (after: After, runs: number) => [
    ...named(
      say.after(after, runs),
      after.changed.filter((one) => !one.gone).map((one) => one.path),
      say.andMore(after.more ?? 0, 'file'),
    ),
    ...named(
      say.gone(after, runs),
      after.changed.filter((one) => one.gone).map((one) => one.path),
    ),
    ...named(say.perhaps(after.perhaps, true), after.perhaps),
    ...named(
      say.wrote(after.wrote, true),
      after.wrote.map((one) => near(one.what, page)),
    ),
    ...theirs(after.others),
    ...[say.held(after)].flatMap((text) => text ?? []),
  ];
  const row = (label: string, ...values: Array<string | undefined>) => {
    const text = values.filter(Boolean).join(' ');
    return text ? [`${label}: ${text}`] : [];
  };
  return [
    say.recorded(page),
    ...facts.pauses.map((one) => say.hole(page, one)),
    ...[say.none(facts), say.lastRun(facts)].flatMap((text) => text ?? []),
    ...runGroups(facts).flatMap((group) => [
      ...group.runs.flatMap(run),
      ...later(group.after, group.runs.length),
    ]),
    ...[say.andMore(facts.more, 'check')].flatMap((text) => text ?? []),
    ...facts.started.map((one) => `${inOneLine(one.label)}: ${say.started(page, one)}`),
    ...facts.apart.map((one) => say.tried(one, shown)),
    ...theirs(facts.others),
    ...[say.uncompared(facts)].flatMap((text) => text ?? []),
    ...[say.cutOff(facts)].flatMap((text) => text ?? []),
    ...facts.numbers.flatMap((one, index) => [
      ...(index ? [] : [say.numbers(facts) ?? '']),
      inOneLine(`${one.path}${one.test ? `, ${one.test}` : ''}`),
      `${say.line('before')}: ${inOneLine(one.before)}`,
      `${say.line('now')}: ${inOneLine(one.now)}`,
    ]),
    ...row(
      LABELS.changed,
      ended(
        [say.files(files.sum), say.lines(files.sum, true)].filter(Boolean).join(', ') || undefined,
      ) ?? say.noFiles(page),
      ended(say.outside(files)),
      say.maybe(files),
    ),
    ...row(LABELS.git, say.branch(page), say.commits(page), say.behind(facts), say.pushed(page)),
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

/**
 * What another agent needs to go on: the last request, the last answer and the recorded facts. It
 * says what was recorded and orders nothing, because no rule knows what is left to do.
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
    recordedLines(say, page).join('\n'),
    names.length ? `${LABELS.files}:\n${[...names, ...(more ? [more] : [])].join('\n')}` : '',
  ]);
}
