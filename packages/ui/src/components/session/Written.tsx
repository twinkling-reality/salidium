import { LABELS } from '@salidium/core/facts';
import type { SessionPage } from '@salidium/protocol';
import { useAppStore } from '../../store/appStore.ts';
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
 * Where no explanation is written, one quiet line at the end of the page says that there could be
 * one. The place that it names is a press.
 */
export function NoneWritten({ page }: { page: SessionPage }) {
  const openSettings = useAppStore((s) => s.openSettings);
  const line = page.written.state === 'off' ? say.writing(page) : undefined;
  if (!line) return null;
  const [before, ...after] = line.split(LABELS.settings);
  return (
    <p className="sp-note sp-unwritten">
      {before}
      {after.length > 0 && (
        <button type="button" className="sp-out" onClick={() => openSettings('models')}>
          {LABELS.settings}
        </button>
      )}
      {after.join(LABELS.settings)}
    </p>
  );
}

/**
 * Why and how, when a model has written it from this record. Ways that run side by side join, and a
 * way that was given up says so.
 */
export function Written({ page }: { page: SessionPage }) {
  const { state, what, why, how, approachChange: other } = page.written;
  // One that is coming and one that did not come stand where it would stand.
  if (state === 'writing' || state === 'failed')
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
