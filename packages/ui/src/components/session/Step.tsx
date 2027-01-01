import { cut, LABELS, type Mark, near } from '@salidium/core/facts';
import type { SessionPage, ShortRun, WayHelper, WayStep } from '@salidium/protocol';
import { Fragment, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ApiError } from '../../api/client.ts';
import { commandName } from '../../lib/commandName.ts';
import { Line } from '../sessions/Row.tsx';
import { Parts, read } from './Answer.tsx';
import { FileLines } from './FileLines.tsx';
import {
  Ending,
  Fold,
  Gap,
  Go,
  Left,
  notDone,
  Printed,
  placeOf,
  Raw,
  Soft,
  say,
  Time,
  useAround,
} from './parts.tsx';

/** Whether a folded part of the page is open now. What is open is never moved into another fold. */
export const isOpen = (place: string): boolean =>
  document.getElementById(place)?.hasAttribute('open') ?? false;

/** The entry behind which more was asked for is gone. What was loaded before begins anew. */
export const isGone = (error: unknown): boolean =>
  error instanceof ApiError && error.status === 409;

/** A result fits into the line of a step. Why there is none is a sentence and stands inside. */
const hasResult = (run: ShortRun) =>
  !say.among(run) && (run.counts !== undefined || run.end !== 'unknown');

/** How a step ended, when it did not simply end, and what came out of it. Each is one text in pieces. */
export function marksOf(step: WayStep, working: boolean): Mark[][] {
  const { runs, exit, ...others } = step;
  const known = runs.filter(hasResult);
  const how = say.how(step, working, say.shownAt(step));
  // The result of a failed run says that it failed.
  const told = step.how === 'failed' && known.some((run) => run.end === 'failed');
  return [
    ...(how && !told ? [[{ text: how }]] : []),
    ...known.map((run) => say.brief(run, working, say.shownAt(step))),
    ...say.seen({ ...others, runs: [], ...(runs.length ? {} : { exit }) }).map((one) => [one]),
  ];
}

const Results = ({ of }: { of: readonly Mark[][] }) =>
  of.map((one, at) => (
    // biome-ignore lint/suspicious/noArrayIndexKey: a result has no name but its place.
    <Fragment key={at}>
      {at > 0 && ', '}
      <Line of={one} />
    </Fragment>
  ));

/** What the agent or Salidium calls a step, or else the first command in it that does something. */
export function titleOf({ title, name, command, path }: WayStep, page: SessionPage): string {
  if (title || name) return near(title || name || '', page);
  if (!command) return cut(near(path ?? '', page), 70);
  return cut(near(commandName(command) ?? LABELS.script, page), 70);
}

/**
 * The time that a step shows. An edit can wait for a yes before it is made, and the record of the
 * files has the time at which it was made.
 */
export const timeOf = ({ command, files, at, end }: WayStep): string =>
  (!command && files > 0 && end) || at;

/** A long output has its beginning and its end, and between them stands how much is missing. */
function Output({ of: { text, gap, left } }: { of: NonNullable<WayStep['printed']> }) {
  return (
    <>
      <Printed className="sp-out-text" text={text.slice(0, gap?.at)} />
      {gap && <Gap gap={gap} left={left} />}
      {gap && gap.at < text.length && <Printed className="sp-out-text" text={text.slice(gap.at)} />}
    </>
  );
}

/** One step: its command and what it printed, or the lines that it changed, and its raw record. */
export function Step({
  page,
  step: recorded,
  working,
}: {
  page: SessionPage;
  step: WayStep;
  working: boolean;
}) {
  const { client, tell } = useAround();
  const [whole, setWhole] = useState<WayStep>();
  // Of a step that went on since then the whole text is another one.
  const step = whole && whole.end === recorded.end ? whole : recorded;
  const { command, path, printed, runs } = step;
  const reasons = runs.filter((run) => !hasResult(run));
  // Of a command the list of files says what it changed.
  const edited = command ? undefined : page.files.list.find((file) => file.step === step.id);
  // The list has the lines of its last change only. Another step made them.
  const later =
    !edited && !command && step.files > 0
      ? page.files.list.find((file) => file.path === path)
      : undefined;
  const withheld = printed && say.withheld(printed);
  /** The title names the one file that it changed. */
  const isNamed = !command && recorded.files === 1;
  return (
    <Fold
      id={placeOf.step(step.id)}
      className="sp-step"
      summary={
        <>
          <Time at={timeOf(step)}>{say.clock(timeOf(step))}</Time>
          <span className="sp-what">
            <Soft text={titleOf(step, page)} />
          </span>
          <span className="sp-is">
            <Results of={marksOf(isNamed ? { ...recorded, files: 0 } : recorded, working)} />
            {isNamed && <Ending>{say.many(1, 'file')}</Ending>}
          </span>
        </>
      }
    >
      {command && <Printed text={command} name={LABELS.command} />}
      {!command && path && (
        <p className="sp-note">
          {later ? (
            <Go to={placeOf.file(later.path)}>
              <Soft text={path} />
            </Go>
          ) : (
            <Soft text={path} />
          )}
        </p>
      )}
      {later && <p className="sp-note">{say.earlierLines(later)}</p>}
      {reasons.map((run) => (
        <p className="sp-note" key={run.command}>
          <Line of={say.brief(run, working, say.shownAt(step))} />
        </p>
      ))}
      {withheld && <p className="sp-note">{withheld}</p>}
      {printed?.text && (
        <>
          <Output of={printed} />
          {say.printed(step) && <p className="sp-note">{say.printed(step)}</p>}
          <Left
            words={printed}
            load={() => {
              client
                .step(page.id, step.id)
                .then(setWhole, (error) => tell({ text: notDone('part', error) }));
            }}
          />
        </>
      )}
      {edited && <FileLines session={page.id} file={edited} inStep />}
      <Raw id={step.raw} />
    </Fold>
  );
}

/** Another agent that did a part of the work: one line, and inside its report and its steps. */
export function Helper({
  page,
  turn,
  helper,
  working,
  sought,
}: {
  page: SessionPage;
  turn: string;
  helper: WayHelper;
  working: boolean;
  /** The same agent with all steps up to one to which a press leads. */
  sought?: WayHelper;
}) {
  const { client, tell } = useAround();
  /** The steps that came on a press, and how many are still missing. */
  const [loaded, setLoaded] = useState<{ steps: WayStep[]; more: number }>();
  const [taken, setTaken] = useState<WayHelper>();
  if (sought && sought !== taken) {
    setTaken(sought);
    setLoaded({ steps: sought.steps, more: sought.more ?? 0 });
  }
  const { report } = helper;
  const known = new Set(helper.steps.map(({ id }) => id));
  const steps = [...helper.steps, ...(loaded?.steps.filter(({ id }) => !known.has(id)) ?? [])];
  const more = loaded?.more ?? helper.more ?? 0;
  const all = steps.length + more;
  const answer = useMemo(() => report && read({ text: report.text }), [report]);
  const marks: Mark[][] = [
    ...(all ? [[{ text: say.many(all, 'step') }]] : []),
    ...steps.flatMap((step) => marksOf(step, working)),
  ];
  const missing = say.noReport(helper);
  if (missing) marks.push([{ text: missing }]);
  const load = () => {
    const after = steps.at(-1)?.id;
    client.steps(page.id, { turn, after }).then(
      ({ entries }) => {
        const next = entries.find((one) => one.is === 'helper' && one.id === helper.id);
        if (next?.is !== 'helper') return;
        setLoaded({ steps: [...(loaded?.steps ?? []), ...next.steps], more: next.more ?? 0 });
      },
      (error) => (isGone(error) ? setLoaded(undefined) : tell({ text: notDone('part', error) })),
    );
  };
  return (
    <Fold
      id={placeOf.step(helper.id)}
      className="sp-step sp-helper"
      summary={
        <>
          <Time at={helper.at}>{say.clock(helper.at)}</Time>
          <span className="sp-what">
            <Soft text={say.helper(helper)} />
          </span>
          <span className="sp-is">
            <Results of={shortened(marks)} />
          </span>
        </>
      }
    >
      {answer && (
        <div className="sp-report">
          <Parts of={answer} />
          {say.cutReport(helper) && <p className="sp-note">{say.cutReport(helper)}</p>}
          <Raw id={report?.gap?.raw} />
        </div>
      )}
      {steps.map((step) => (
        <Step key={step.id} page={page} step={step} working={working} />
      ))}
      {more > 0 && (
        <button type="button" className="sp-press" onClick={load}>
          {say.andMore(more, 'step')}
        </button>
      )}
    </Fold>
  );
}

/** A line has room for a few marks, and each of them once. All of them stand at the steps. */
const shortened = (marks: readonly Mark[][]): Mark[][] => {
  const texts = marks.map((one) => one.map(({ text }) => text).join(''));
  return marks.filter((_, at) => texts.indexOf(texts[at] ?? '') === at).slice(0, 4);
};

/** The step on whose line the keyboard is, as the page stands before this change. */
const stepWithKeyboard = () => document.activeElement?.closest('.sp-step')?.id;

/** Steps that only looked, in one line. It takes the keyboard along from a step that it joins. */
export function Quiet({
  page,
  steps,
  working,
}: {
  page: SessionPage;
  steps: readonly WayStep[];
  working: boolean;
}) {
  const line = useRef<HTMLSpanElement>(null);
  const before = stepWithKeyboard();
  const hadIt = steps.find(({ id }) => placeOf.step(id) === before)?.id;
  useLayoutEffect(() => {
    if (!hadIt || stepWithKeyboard()) return;
    const fold = line.current?.closest('details');
    const own = fold?.open ? document.getElementById(placeOf.step(hadIt)) : fold;
    own?.querySelector('summary')?.focus({ preventScroll: true });
  });
  const [first] = steps;
  if (!first) return null;
  return (
    <Fold
      className="sp-step sp-quiet"
      summary={
        <>
          <Time at={first.at}>{say.clock(first.at)}</Time>
          <span className="sp-what" ref={line}>
            {say.many(steps.length, 'step')}:{' '}
            <Soft text={steps.map((step) => titleOf(step, page)).join(', ')} />
          </span>
        </>
      }
    >
      {steps.map((step) => (
        <Step key={step.id} page={page} step={step} working={working} />
      ))}
    </Fold>
  );
}
