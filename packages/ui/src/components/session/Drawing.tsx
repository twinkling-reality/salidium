import type { SessionPage } from '@salidium/protocol';
import { NAMES } from '../names.ts';
import { keyed, Soft, say } from './parts.tsx';
import { Name, useNamed } from './Quoted.tsx';

/** In the middle of which part of the width a box stands, of several of one size. */
const middles = (n: number) => Array.from({ length: n }, (_, at) => ((at + 0.5) / n) * 100);

/**
 * The lines from some boxes to those below them. `down`: the ones of a narrow page, where all boxes
 * stand below each other.
 */
function Flow({ from, to, down = false }: { from: number[]; to: number[]; down?: boolean }) {
  return (
    <div className={`dg-flow ${down ? 'is-down' : ''}`.trim()} aria-hidden="true">
      <svg viewBox="0 0 100 40" preserveAspectRatio="none" focusable="false" aria-hidden="true">
        {from.flatMap((a) =>
          to.map((b) => <path key={`${a} ${b}`} d={`M${a} 0C${a} 24 ${b} 12 ${b} 36`} />),
        )}
      </svg>
      {to.map((b) => (
        <i key={b} style={{ left: `${b}%` }} />
      ))}
    </div>
  );
}

/** Steps in boxes beside each other. `then`: each one follows from the one before. */
function Cells({ steps, then = false }: { steps: readonly string[]; then?: boolean }) {
  return (
    <ol className={`dg-cells ${then ? 'is-then' : ''}`.trim()}>
      {keyed(steps, (step) => step).map(([key, step]) => (
        <li key={key}>{step}</li>
      ))}
    </ol>
  );
}

function Stops({ steps }: { steps: readonly string[] }) {
  return (
    <ol className="dg-stops">
      {keyed(steps, (step) => step).map(([key, step]) => (
        <li key={key}>{step}</li>
      ))}
    </ol>
  );
}

/** Why it happened: the ways that led there, where they meet, and what came of it. */
function Why({ why }: { why: NonNullable<SessionPage['written']['why']> }) {
  const { summary, lanes, chain } = why;
  const starts = middles(lanes.length);
  return (
    <div className="dg-part is-why">
      <h2>{NAMES.why}</h2>
      {summary && <p>{summary}</p>}
      {lanes.length > 0 && (
        <div className="dg-paths">
          {lanes.map((lane) => (
            <div className="dg-path" key={lane.title}>
              <h3>{lane.title}</h3>
              <Stops steps={lane.steps} />
            </div>
          ))}
        </div>
      )}
      {lanes.length > 0 && chain.length > 0 && (
        <>
          <Flow from={starts} to={middles(chain.length).slice(0, 1)} />
          <Flow from={starts} to={[50]} down />
        </>
      )}
      {chain.length > 0 && <Cells steps={chain} then />}
    </div>
  );
}

/** How it was solved: the place that was changed, and what it does now. The place opens in the record. */
function How({ how }: { how: NonNullable<SessionPage['written']['how']> }) {
  const { summary, root, steps } = how;
  const isNamed = useNamed(root ?? '');
  return (
    <div className="dg-part is-how">
      <h2>{NAMES.how}</h2>
      {summary && <p>{summary}</p>}
      {root && (
        <>
          <p className="dg-root">
            {isNamed ? <Name name={root} /> : <span>{<Soft text={root} />}</span>}
          </p>
          {steps.length > 0 && (
            <>
              <Flow from={[50]} to={middles(steps.length)} />
              <Flow from={[50]} to={[50]} down />
            </>
          )}
        </>
      )}
      {steps.length > 0 && <Cells steps={steps} />}
    </div>
  );
}

/** The way that was tried first and the one that was taken, each with its steps. */
function Turned({ page }: { page: SessionPage }) {
  const { approachChange } = page.written;
  if (!approachChange) return null;
  const { from, fromSteps, to, toSteps, why } = approachChange;
  return (
    <div className="dg-part is-how">
      <h2>{NAMES.approachChanged}</h2>
      {why && <p>{why}</p>}
      <div className="dg-paths">
        <div className="dg-path is-left">
          <p className="dg-which">{say.dropped(page)}</p>
          <h3>{from}</h3>
          <Stops steps={fromSteps} />
        </div>
        <div className="dg-path">
          <p className="dg-which">{say.chosen(page)}</p>
          <h3>{to}</h3>
          <Stops steps={toSteps} />
        </div>
      </div>
    </div>
  );
}

/**
 * What a model made of the record, as a drawing: what it was about, why it happened and how it was
 * solved. It stands before the words, and its foot says who wrote it and that it can be wrong.
 */
export function Drawing({ page }: { page: SessionPage }) {
  const { state, what, why, how, approachChange } = page.written;
  if (state === 'writing' || state === 'failed')
    return (
      <section className="dg is-none" aria-label={NAMES.explanation}>
        <p className="sp-note" role="status">
          {state === 'writing' && <span className="sp-works" aria-hidden="true" />}
          {say.writing(page)}
        </p>
      </section>
    );
  if (state !== 'ready' || (!what && !why && !how && !approachChange)) return null;
  const hasWhy = why && (why.summary || why.chain.length > 0 || why.lanes.length > 0);
  return (
    <section className="dg" aria-label={NAMES.explanation}>
      {/* Whose words these are, as over those of the agent. Who wrote them and when stands below. */}
      <p className="dg-who">{NAMES.aiExplanation}</p>
      {what && <p className="dg-what">{what.summary}</p>}
      {what?.currently && <p className="dg-now">{what.currently}</p>}
      {hasWhy && <Why why={why} />}
      {how && <How how={how} />}
      <Turned page={page} />
      <p className="dg-by">{say.explained(page)}</p>
    </section>
  );
}
