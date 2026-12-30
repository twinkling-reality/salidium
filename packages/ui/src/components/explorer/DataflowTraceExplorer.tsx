/**
 * Flat, Collapsible Boundary Dataflow Trace List.
 *
 * Replaces 3-level nested card boxes and repeated primary CTA buttons with a single 1px hairline
 * list where each flow expands inline to show its exact `source -> assign -> call -> sink` path.
 */
import type { Loc } from '@salidium/views';
import { useState } from 'react';
import { type DataflowFindingDto, formatLocShort } from '../../api/explorerClient.ts';

export interface DataflowTraceExplorerProps {
  findings: readonly DataflowFindingDto[];
  /** All that were found, when `findings` holds the first ones only. */
  total?: number;
  sanitizedCount?: number;
  compilerBacked?: boolean;
  /** What the search knows, for the case that it found nothing. */
  scope?: string;
  heading?: string;
  onOpenPack: (opts: { title: string; locs?: Loc[] }) => void;
}

const ROLE_LABELS: Record<string, string> = {
  source: 'source',
  assign: 'assign',
  call: 'call',
  sink: 'sink',
};

export function DataflowTraceExplorer({
  findings,
  total = findings.length,
  sanitizedCount,
  compilerBacked,
  scope = '',
  heading = 'Boundary dataflow',
  onOpenPack,
}: DataflowTraceExplorerProps) {
  const shown = findings.slice(0, 16);
  const more = total - shown.length;
  const [expandedId, setExpandedId] = useState<string | null>(findings[0]?.id ?? null);

  return (
    <section
      className="ex-section-block"
      aria-label={heading}
      data-testid="dataflow-trace-explorer"
    >
      <div className="ex-section-bar">
        <h3 className="ex-section-label">
          {heading} ({total})
        </h3>
        <span className="ex-quiet mono">
          {[
            typeof sanitizedCount === 'number' ? `${sanitizedCount} guarded` : null,
            compilerBacked !== undefined
              ? compilerBacked
                ? 'calls from an index'
                : 'calls by name'
              : null,
          ]
            .filter(Boolean)
            .join(' · ')}
        </span>
      </div>

      {findings.length === 0 ? (
        <p className="ex-quiet">{`No data flow was found. ${scope}`.trim()}</p>
      ) : (
        <div className="ex-hairline-list">
          {shown.map((f) => {
            const isOpen = expandedId === f.id;
            const traceLocs = f.trace.map((step) => step.loc);
            return (
              <article
                key={f.id}
                className={`ex-flow-row ${f.severity === 'high' ? 'is-high' : ''}`}
                data-testid="dataflow-trace-card"
              >
                <div className="ex-flow-head">
                  <button
                    type="button"
                    className="ex-flow-toggle"
                    aria-expanded={isOpen}
                    onClick={() => setExpandedId(isOpen ? null : f.id)}
                  >
                    <span className={`ex-sev-dot is-${f.severity}`} aria-hidden="true" />
                    <span className="ex-flow-route mono">
                      {f.sourceKind} -&gt; {f.sinkKind}
                    </span>
                    <span className="ex-row-title">{f.title}</span>
                    <span className="ex-quiet mono">
                      {f.hopCount === 0
                        ? 'same fn'
                        : `${f.hopCount} ${f.hopCount === 1 ? 'hop' : 'hops'}`}
                    </span>
                  </button>
                  <div className="ex-row-end">
                    <button
                      type="button"
                      className="ex-loc-link mono"
                      onClick={() =>
                        onOpenPack({
                          title: `${f.sourceKind} -> ${f.sinkKind}`,
                          locs: traceLocs.length > 0 ? traceLocs : [f.sourceLoc, f.sinkLoc],
                        })
                      }
                      data-testid="pin-dataflow-pack-btn"
                    >
                      {formatLocShort(f.sinkLoc)}
                    </button>
                  </div>
                </div>

                {isOpen && (
                  <div className="ex-flow-detail">
                    <p className="ex-row-desc">{f.detail}</p>
                    <ol className="ex-flow-chain" aria-label={`Dataflow steps for ${f.id}`}>
                      {f.trace.map((step) => (
                        <li
                          key={`${f.id}-${step.role}-${step.symbol}-${step.loc.path}:${step.loc.startLine}-${step.loc.endLine}`}
                          className={`ex-flow-step is-${step.role}`}
                          data-testid="dataflow-trace-step"
                        >
                          <span className="ex-step-role mono">
                            {ROLE_LABELS[step.role] ?? step.role}
                          </span>
                          <code className="mono ex-step-sym">{step.symbol}</code>
                          <span className="ex-quiet ex-truncate">{step.detail}</span>
                          <button
                            type="button"
                            className="ex-loc-link mono"
                            onClick={() =>
                              onOpenPack({
                                title: `${step.role}: ${step.symbol}`,
                                locs: [step.loc],
                              })
                            }
                          >
                            {formatLocShort(step.loc)}
                          </button>
                        </li>
                      ))}
                    </ol>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
      {more > 0 && <p className="ex-quiet">{more} more are not listed.</p>}
    </section>
  );
}
