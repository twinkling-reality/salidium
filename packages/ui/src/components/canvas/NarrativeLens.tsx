import { Loading } from '../Loading.tsx';

/** Which shapes a diagram used, so the page can explain only the marks actually on it. */
export interface Marks {
  junction?: boolean;
  outcome?: boolean;
}

/**
 * A run of steps flowing left to right, each following from the one before. Arrowheads sit in the
 * gaps between nodes; the last node is the one the run arrives at, so it carries the emphasis.
 */
export function Chain({
  steps,
  terminal = 'accent',
}: {
  steps: string[];
  terminal?: 'accent' | 'good' | 'bad' | 'none';
}) {
  if (steps.length === 0) return null;
  return (
    <ol className={`fd-chain end-${terminal}`}>
      {steps.map((s, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: steps are free text and may repeat.
        <li className="fd-node" key={`${i}:${s}`}>
          {s}
        </li>
      ))}
    </ol>
  );
}

/**
 * Concurrent actors that converge. The lanes run side by side; a junction gathers a stem from each
 * lane onto one bus and drops a single trunk out of its centre.
 */
export function Converge({
  lanes,
  trunk,
}: {
  lanes: Array<{ title: string; steps: string[] }>;
  trunk: string[];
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
              {lane.steps.map((s, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: steps are free text and may repeat.
                <li key={`${i}:${s}`}>{s}</li>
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

function Junction({ count, fanOut = false }: { count: number; fanOut?: boolean }) {
  return (
    <div
      className={`fd-junction ${fanOut ? 'is-fan' : ''}`}
      style={{ '--lanes': count } as React.CSSProperties}
      aria-hidden="true"
    >
      <span className="fd-trunk" />
      <span className="fd-bus" />
      <div className="fd-stems">
        {Array.from({ length: count }, (_, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: positional stems, nothing else to key on.
          <span key={i} />
        ))}
      </div>
    </div>
  );
}

/**
 * A component and the operations that hang beneath it.
 */
export function Tree({ root, steps }: { root: string | null; steps: string[] }) {
  if (steps.length === 0) return null;
  if (!root) return <div className="fd-tree">{<Branches steps={steps} />}</div>;
  return (
    <div className="fd-tree has-root">
      <p className="fd-root mono">{root}</p>
      <Junction count={steps.length} fanOut />
      <Branches steps={steps} />
    </div>
  );
}

function Branches({ steps }: { steps: string[] }) {
  return (
    <ul
      className="fd-branches"
      style={{ gridTemplateColumns: `repeat(${steps.length}, minmax(0, 1fr))` }}
    >
      {steps.map((s, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: steps are free text and may repeat.
        <li className="fd-node" key={`${i}:${s}`}>
          {s}
        </li>
      ))}
    </ul>
  );
}

export function BeforeAfter({
  from,
  fromSteps,
  to,
  toSteps,
  why,
}: {
  from: string;
  fromSteps: string[];
  to: string;
  toSteps: string[];
  why: string;
}) {
  return (
    <div className="fd-ba">
      <div className="fd-ba-side is-was">
        <p className="fd-ba-label">Was</p>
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
        <p className="fd-ba-label">Now</p>
        <p className="fd-ba-head">{to}</p>
        <Chain steps={toSteps} terminal="good" />
      </div>
    </div>
  );
}

export function Legend({ marks }: { marks: Marks }) {
  const items: Array<[string, string]> = [];
  if (marks.junction) items.push(['fd-key-junction', 'where separate paths meet']);
  if (marks.outcome) items.push(['fd-key-outcome', 'abandoned, and adopted']);
  if (items.length === 0) return null;
  return (
    <ul className="fd-legend">
      {items.map(([cls, label]) => (
        <li key={cls}>
          <span className={`fd-key ${cls}`} aria-hidden="true" />
          {label}
        </li>
      ))}
    </ul>
  );
}

/**
 * Status note when a session has zero turns yet or is explicitly rendered standalone.
 */
export function ExplanationPending({
  turns,
  status,
  cadence,
}: {
  turns: number;
  status: 'generating' | 'generated' | 'disabled' | 'unavailable' | 'failed' | undefined;
  cadence: 'off' | 'session' | 'turn' | undefined;
}) {
  if (turns === 0)
    return (
      <section className="ex-pending" role="status">
        <p>Nothing has happened in this session yet.</p>
      </section>
    );
  if (status === 'generating')
    return (
      <section className="ex-pending is-running" role="status">
        <p className="ex-pending-main">
          <Loading label="Reading the session" size="md" />
        </p>
        <p>
          Writing a plain-English Why and How summary from a bounded, redacted record of this
          session.
        </p>
      </section>
    );
  if (status === 'disabled')
    return (
      <section className="ex-pending" role="status">
        <p className="ex-pending-main">Written summaries are off.</p>
        <p>Local-only mode makes no model calls. Change this any time in Models &amp; Usage.</p>
      </section>
    );
  if (status === 'unavailable')
    return (
      <section className="ex-pending" role="status">
        <p className="ex-pending-main">No written summary for this session.</p>
        <p>
          No compatible Claude Code or Codex command is available. Observed facts are still
          available in Evidence.
        </p>
      </section>
    );
  if (status === 'failed')
    return (
      <section className="ex-pending" role="status">
        <p className="ex-pending-main">No written summary for this session.</p>
        <p>
          The model returned no usable summary. Observed facts are still available in Evidence, and
          the next turn will try again.
        </p>
      </section>
    );
  return (
    <section className="ex-pending" role="status">
      <p className="ex-pending-main">No written summary yet.</p>
      <p>
        {cadence === 'session'
          ? 'One is written after this session ends or goes quiet.'
          : cadence === 'turn'
            ? 'One is written after the agent finishes its next reply.'
            : 'Choose when to write one in Models & Usage.'}
      </p>
    </section>
  );
}
