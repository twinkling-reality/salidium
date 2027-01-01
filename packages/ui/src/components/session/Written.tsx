import { LABELS } from '@salidium/core/facts';
import type { SessionPage } from '@salidium/protocol';
import { useState } from 'react';
import { useAppStore } from '../../store/appStore.ts';
import { storageGet, storageSet } from '../../store/storagePreferences.ts';
import { NAMES } from '../names.ts';
import { say } from './parts.tsx';

function Chain({
  steps,
  terminal = 'accent',
}: {
  steps: readonly string[];
  terminal?: 'accent' | 'good' | 'bad' | 'none';
}) {
  if (steps.length === 0) return null;
  return (
    <ol className={`fd-chain end-${terminal}`}>
      {steps.map((step, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: free text steps can repeat.
        <li className="fd-node" key={`${i}:${step}`}>
          {step}
        </li>
      ))}
    </ol>
  );
}

function Junction({ count, fanOut = false }: { count: number; fanOut?: boolean }) {
  return (
    <div
      className={`fd-junction ${fanOut ? 'is-fan' : ''}`.trim()}
      style={{ '--lanes': count } as React.CSSProperties}
      aria-hidden="true"
    >
      <span className="fd-trunk" />
      <span className="fd-bus" />
      <div className="fd-stems">
        {Array.from({ length: count }, (_, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: positional stems.
          <span key={i} />
        ))}
      </div>
    </div>
  );
}

function Converge({
  lanes,
  trunk,
}: {
  lanes: ReadonlyArray<{ title: string; steps: readonly string[] }>;
  trunk: readonly string[];
}) {
  return (
    <div className="fd-converge">
      <div
        className="fd-lanes"
        style={{ gridTemplateColumns: `repeat(${lanes.length}, minmax(0, 1fr))` }}
      >
        {lanes.map((lane) => (
          <div className="fd-lane" key={lane.title}>
            <p className="fd-lane-title">{lane.title}</p>
            <ol className="fd-lane-steps">
              {lane.steps.map((step, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: free text steps can repeat.
                <li key={`${i}:${step}`}>{step}</li>
              ))}
            </ol>
          </div>
        ))}
      </div>
      {trunk.length > 0 && (
        <>
          <Junction count={lanes.length} />
          <Chain steps={trunk} />
        </>
      )}
    </div>
  );
}

function Branches({ steps }: { steps: readonly string[] }) {
  return (
    <ul
      className="fd-branches"
      style={{ gridTemplateColumns: `repeat(${steps.length}, minmax(0, 1fr))` }}
    >
      {steps.map((step, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: free text steps can repeat.
        <li className="fd-node" key={`${i}:${step}`}>
          {step}
        </li>
      ))}
    </ul>
  );
}

function Tree({ root, steps }: { root: string | undefined; steps: readonly string[] }) {
  if (steps.length === 0) return null;
  if (!root) {
    return (
      <div className="fd-tree">
        <Branches steps={steps} />
      </div>
    );
  }
  return (
    <div className="fd-tree has-root">
      <p className="fd-root mono">{root}</p>
      <Junction count={steps.length} fanOut />
      <Branches steps={steps} />
    </div>
  );
}

function BeforeAfter({
  from,
  fromSteps,
  to,
  toSteps,
  why,
  dropped,
  chosen,
}: {
  from: string;
  fromSteps: readonly string[];
  to: string;
  toSteps: readonly string[];
  why: string;
  dropped: string;
  chosen: string;
}) {
  return (
    <div className="fd-ba">
      <div className="fd-ba-side is-was">
        <p className="fd-ba-label">{dropped}</p>
        <p className="fd-ba-head">{from}</p>
        <Chain steps={fromSteps} terminal="bad" />
      </div>
      {why && (
        <p className="fd-ba-why">
          <span className="fd-ba-pivot" aria-hidden="true" />
          <span>{why}</span>
        </p>
      )}
      <div className="fd-ba-side is-now">
        <p className="fd-ba-label">{chosen}</p>
        <p className="fd-ba-head">{to}</p>
        <Chain steps={toSteps} terminal="good" />
      </div>
    </div>
  );
}

/** That somebody saw where explanations are turned on. */
const OFFERED = 'salidium.explanations.offered';

/**
 * The offer of a drawing where explanations are off. Once it was followed no page makes it again, and
 * none makes it while the agent works or waits for the person.
 */
export function NoneWritten({ page }: { page: SessionPage }) {
  const openSettings = useAppStore((s) => s.openSettings);
  const [isOffered] = useState(() => storageGet(OFFERED) !== null);
  const isOver = page.state !== 'waits' && page.state !== 'works';
  if (isOffered || !isOver || page.written.state !== 'off') return null;
  return (
    <p className="sp-unwritten">
      <button
        type="button"
        className="sp-btn"
        onClick={() => {
          storageSet(OFFERED, 'yes');
          openSettings('models');
        }}
      >
        {NAMES.turnOnExplanations}
      </button>
    </p>
  );
}

/** Restored v1 editorial explanation sheet with architectural flow diagrams. */
export function Written({ page }: { page: SessionPage }) {
  const { state, what, why, how, approachChange: ac } = page.written;
  if (state === 'writing' || state === 'failed') {
    return (
      <section className="ex" aria-label={LABELS.why}>
        <h2>{LABELS.why}</h2>
        <p className="ex-summary">{say.writing(page)}</p>
      </section>
    );
  }
  if (state !== 'ready' || (!what && !why && !how)) return null;

  const lanes = why?.lanes ?? [];
  const hasWhy = Boolean(why && (why.chain.length > 0 || lanes.length > 0));
  const converging = lanes.length > 1;
  const hasLegend = converging || Boolean(ac);

  return (
    <section className="ex" aria-label={LABELS.why}>
      <h2 className="sr-only">{LABELS.why}</h2>
      {what && <p className="ex-what">{what.summary}</p>}
      {what?.currently && (
        <p className="ex-now">
          <span className="ex-now-key">Now</span>
          {what.currently}
        </p>
      )}

      {hasWhy && why && (
        <div className="ex-block" data-diagram-tone="why">
          <h2 className="ex-title">Why</h2>
          {why.summary && <p className="ex-summary">{why.summary}</p>}
          <div className="ex-diagram">
            {converging ? (
              <Converge lanes={lanes} trunk={why.chain} />
            ) : (
              <Chain steps={why.chain} />
            )}
          </div>
        </div>
      )}

      {how && (
        <div className="ex-block" data-diagram-tone="how">
          <h2 className="ex-title">How</h2>
          {how.summary && <p className="ex-summary">{how.summary}</p>}
          <div className="ex-diagram">
            <Tree root={how.root ?? undefined} steps={how.steps} />
          </div>
        </div>
      )}

      {ac && (
        <div className="ex-block">
          <h2 className="ex-title">Approach changed</h2>
          <div className="ex-diagram">
            <BeforeAfter
              from={ac.from}
              fromSteps={ac.fromSteps}
              to={ac.to}
              toSteps={ac.toSteps}
              why={ac.why}
              dropped={say.dropped(page) ?? 'Was'}
              chosen={say.chosen(page) ?? 'Now'}
            />
          </div>
        </div>
      )}

      <footer className="ex-foot">
        {hasLegend ? (
          <ul className="fd-legend">
            {converging && (
              <li>
                <span className="fd-key fd-key-junction" aria-hidden="true" />
                where separate paths meet
              </li>
            )}
            {ac && (
              <li>
                <span className="fd-key fd-key-outcome" aria-hidden="true" />
                abandoned, and adopted
              </li>
            )}
          </ul>
        ) : (
          <span />
        )}
        <p className="ex-mark">{say.explained(page)}</p>
      </footer>
    </section>
  );
}
