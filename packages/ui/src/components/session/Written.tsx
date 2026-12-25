import { LABELS } from '@salidium/core/facts';
import type { SessionPage } from '@salidium/protocol';
import { say, Who } from './parts.tsx';

const Points = ({ list }: { list: readonly string[] }) => (
  <ol>
    {list.map((one, at) => (
      // biome-ignore lint/suspicious/noArrayIndexKey: a step has no name but its place.
      <li key={at}>{one}</li>
    ))}
  </ol>
);

/**
 * Why and how, when a model has written it from this record. Ways that run side by side join, and a
 * way that was given up says so.
 */
export function Written({ page }: { page: SessionPage }) {
  const { state, what, why, how, approachChange: other } = page.written;
  // Without an explanation there is nothing to say here. Settings tells how to turn them on.
  if (state === 'writing')
    return (
      <section className="sp-why">
        <h2>{LABELS.why}</h2>
        <p className="sp-note">{say.writing(page)}</p>
      </section>
    );
  if (state !== 'ready') return null;
  if (!what && !why && !how) return null;
  const lanes = why?.lanes ?? [];
  return (
    <section className="sp-why">
      <h2>{LABELS.why}</h2>
      <Who>{say.explained(page)}</Who>
      {what && (
        <>
          <p className="sp-note">{LABELS.happened}</p>
          <p>{what.summary}</p>
        </>
      )}
      {what?.currently && (
        <>
          <p className="sp-note">{LABELS.atThatTime}</p>
          <p>{what.currently}</p>
        </>
      )}
      {why && (
        <>
          <p>{why.summary}</p>
          {lanes.length > 0 && (
            <div className={`sp-lanes ${lanes.length === 2 ? 'is-joined' : ''}`.trim()}>
              {lanes.map((lane) => (
                <div key={lane.title}>
                  <b>{lane.title}</b>
                  <Points list={lane.steps} />
                </div>
              ))}
            </div>
          )}
          <div className="sp-chain">
            <Points list={why.chain} />
          </div>
        </>
      )}
      {other && (
        <div className="sp-lanes is-ways">
          <div className="is-off">
            <p className="sp-note">{say.dropped(page)}</p>
            <b>{other.from}</b>
            <Points list={other.fromSteps} />
            <p>{other.why}</p>
          </div>
          <div>
            <p className="sp-note">{say.chosen(page)}</p>
            <b>{other.to}</b>
            <Points list={other.toSteps} />
          </div>
        </div>
      )}
      {how && (
        <>
          <p>{how.summary}</p>
          <div className="sp-chain">
            {how.root && <b>{how.root}</b>}
            <Points list={how.steps} />
          </div>
        </>
      )}
    </section>
  );
}
