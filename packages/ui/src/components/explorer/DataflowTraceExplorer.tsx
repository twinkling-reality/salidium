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
  sanitizedCount?: number;
  compilerBacked?: boolean;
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
  sanitizedCount,
  compilerBacked,
  heading = 'Boundary dataflow',
  onOpenPack,
}: DataflowTraceExplorerProps) {
  const [expandedId, setExpandedId] = useState<string | null>(findings[0]?.id ?? null);

  return (
    <section
      className="ex-section-block"
      aria-label={heading}
      data-testid="dataflow-trace-explorer"
    >
      <div className="ex-section-bar">
        <h3 className="ex-section-label">
          {heading} ({findings.length})
        </h3>
        <span className="ex-quiet mono">
          {[
            typeof sanitizedCount === 'number' ? `${sanitizedCount} guarded` : null,
            compilerBacked !== undefined ? (compilerBacked ? 'compiler CFG' : 'syntax CFG') : null,
          ]
            .filter(Boolean)
            .join(' · ')}
        </span>
      </div>

      {findings.length === 0 ? (
        <p className="ex-quiet">
          No unguarded boundary input flows reached SQL, shell, filesystem, HTML, SSRF, or dynamic
          execution sinks.
        </p>
      ) : (
        <div className="ex-hairline-list">
          {findings.slice(0, 16).map((f) => {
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
    </section>
  );
}
