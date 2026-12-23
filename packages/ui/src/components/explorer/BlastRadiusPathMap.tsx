/**
 * Interactive Transitive Blast-Radius & Shortest-Path Visualization (Workstream 2).
 *
 * Shared by `Understand` (Depth 2 Impact) and `Change Review` (Priority 4):
 * - Renders bounded shortest impact paths (`<= 12` paths, `<= 6` hops each) from changed/origin
 *   declarations through intermediate callers to affected entrypoints/subsystems.
 * - Displays explicit per-hop soundness indicators (`Proved` vs `Open: N` vs `Syntax` vs `Contract`)
 *   using crisp SVG icons paired with accessible text labels.
 * - Every hop button opens Depth 3 `context.pack` directly at that hop's verified `Loc`.
 */
import type { Loc } from '@salidium/views';
import { formatLocShort, type ImpactHopDto, type ImpactPathDto } from '../../api/explorerClient.ts';
import { SoundnessBadge } from './UnderstandPanel.tsx';

export interface BlastRadiusPathMapProps {
  paths: ImpactPathDto[];
  affectedSubsystems?: string[];
  maxDepth?: number;
  title?: string;
  onOpenPack: (opts: { title: string; locs?: Loc[] }) => void;
  testId?: string;
}

const MAX_RENDERED_PATHS = 12;
const MAX_HOPS_PER_PATH = 6;

function HopSoundnessGlyph({
  backend,
  complete,
  openSites,
}: {
  backend: ImpactHopDto['backend'];
  complete: boolean;
  openSites: number;
}) {
  if (backend === 'compiler' && complete && openSites === 0) {
    return (
      <span className="explorer-hop-sound is-proved" title="Compiler-proved call edge">
        <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
          <circle cx="6" cy="6" r="5" fill="none" stroke="currentColor" strokeWidth="1.4" />
          <path
            d="M3.6 6.1 L5.3 7.8 L8.5 4.2"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
        <span>Proved</span>
      </span>
    );
  }
  if (backend === 'compiler') {
    return (
      <span
        className="explorer-hop-sound is-open"
        title={`Compiler analysis found ${openSites} open dynamic call sites`}
      >
        <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
          <path
            d="M6 1.5 L10.8 10 L1.2 10 Z"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinejoin="round"
          />
          <line x1="6" y1="4.7" x2="6" y2="7.3" stroke="currentColor" strokeWidth="1.3" />
          <circle cx="6" cy="8.7" r="0.7" fill="currentColor" />
        </svg>
        <span>Open: {openSites}</span>
      </span>
    );
  }
  if (backend === 'links') {
    return (
      <span className="explorer-hop-sound is-contract" title="Cross-boundary contract edge">
        <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
          <rect
            x="1.5"
            y="3.5"
            width="4.5"
            height="5"
            rx="2"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.3"
          />
          <rect
            x="6"
            y="3.5"
            width="4.5"
            height="5"
            rx="2"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.3"
          />
        </svg>
        <span>Contract</span>
      </span>
    );
  }
  return (
    <span className="explorer-hop-sound is-syntax" title="Syntax-only call resolution">
      <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
        <polygon
          points="6,1.2 10.8,6 6,10.8 1.2,6"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.3"
          strokeDasharray="2 1.2"
        />
      </svg>
      <span>Syntax</span>
    </span>
  );
}

export function BlastRadiusPathMap({
  paths,
  affectedSubsystems = [],
  maxDepth,
  title = 'Shortest Transitive Impact Paths',
  onOpenPack,
  testId = 'blast-radius-path-map',
}: BlastRadiusPathMapProps) {
  const boundedPaths = paths.slice(0, MAX_RENDERED_PATHS);
  if (boundedPaths.length === 0) {
    return null;
  }

  return (
    <div className="explorer-blast-wrap" data-testid={testId}>
      <div className="explorer-section-head" style={{ marginBottom: 10 }}>
        <div className="explorer-title-group">
          <h3 className="explorer-subhead" style={{ marginBottom: 0 }}>
            {title} ({boundedPaths.length}
            {paths.length > boundedPaths.length ? ` of ${paths.length}` : ''})
          </h3>
          {maxDepth !== undefined && (
            <span className="explorer-badge mono">Max depth: {maxDepth}</span>
          )}
        </div>
        {affectedSubsystems.length > 0 && (
          <div className="explorer-controls">
            {affectedSubsystems.slice(0, 6).map((sub) => (
              <span key={sub} className="explorer-badge mono">
                {sub}
              </span>
            ))}
          </div>
        )}
      </div>

      <div className="explorer-blast-paths">
        {boundedPaths.map((p) => {
          const hops = p.hops.slice(0, MAX_HOPS_PER_PATH);
          const hopChainKey = hops.map((h) => `${h.nodeId}:${h.line}`).join('>');
          return (
            <div
              key={`${p.direction}-${p.targetLabel}-${p.targetLoc.path}-${p.targetLoc.startLine}-${hopChainKey}`}
              className="explorer-blast-row"
              data-testid="blast-radius-path-row"
            >
              <div className="explorer-blast-row-head">
                <div className="explorer-title-group">
                  <span className="explorer-badge">{p.targetKind}</span>
                  <strong>{p.targetLabel}</strong>
                  <span className="explorer-muted mono">
                    {p.targetSubsystem} | {p.hopCount} {p.hopCount === 1 ? 'hop' : 'hops'}
                  </span>
                </div>
                <div className="explorer-controls">
                  <SoundnessBadge
                    backend={hops[0]?.backend ?? 'syntax'}
                    complete={p.pathComplete}
                    openSites={p.totalOpenSites}
                  />
                  <button
                    type="button"
                    className="explorer-loc-btn"
                    onClick={() => onOpenPack({ title: p.targetLabel, locs: [p.targetLoc] })}
                  >
                    {formatLocShort(p.targetLoc)}
                  </button>
                </div>
              </div>

              <ol className="explorer-hop-chain" aria-label={`Impact path to ${p.targetLabel}`}>
                {hops.map((hop, hopIdx) => (
                  <li
                    key={`${hop.step}-${hop.nodeId}-${hop.loc.path}-${hop.loc.startLine}`}
                    className="explorer-hop-item"
                  >
                    {hopIdx > 0 && (
                      <span className="explorer-hop-arrow" aria-hidden="true">
                        <svg width="24" height="14" viewBox="0 0 24 14" aria-hidden="true">
                          <line
                            x1="1"
                            y1="7"
                            x2="18"
                            y2="7"
                            stroke="var(--border-strong)"
                            strokeWidth="1.5"
                          />
                          <path d="M16 3.5 L22 7 L16 10.5 Z" fill="var(--border-strong)" />
                        </svg>
                      </span>
                    )}
                    <button
                      type="button"
                      className="explorer-hop-card"
                      onClick={() =>
                        onOpenPack({
                          title: `${hop.symbolName} (${hop.path})`,
                          locs: [hop.loc],
                        })
                      }
                      data-testid="blast-hop-btn"
                    >
                      <span className="explorer-hop-top">
                        <span className="explorer-hop-sym mono">{hop.symbolName}</span>
                        <HopSoundnessGlyph
                          backend={hop.backend}
                          complete={hop.complete}
                          openSites={hop.openSites}
                        />
                      </span>
                      <span className="explorer-hop-loc mono">
                        {formatLocShort(hop.loc)} | {hop.edgeKind}
                      </span>
                    </button>
                  </li>
                ))}
              </ol>
            </div>
          );
        })}
      </div>
    </div>
  );
}
