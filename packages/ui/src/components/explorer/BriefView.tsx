/**
 * Crisp Monochrome Reading Mode (`Customize -> Reading`).
 *
 * Shows a single clean numbered breakdown of core modules with their real sub-areas
 * and inline file expansion. Zero beige wrapper, zero pastel noise, zero repeated sections.
 */
import type { Loc } from '@salidium/views';
import { useMemo, useState } from 'react';
import type {
  ChangeReviewDto,
  DualBoundLabelDto,
  ExplorerClient,
  GraphExpandDto,
  GraphOverviewDto,
  GraphSubsystemDto,
} from '../../api/explorerClient.ts';
import type { ExplorerPreferences } from './explorerPrefs.ts';
import { buildModuleCopyMap, isToolingSubsystem } from './moduleCopy.ts';

export interface BriefViewProps {
  client: ExplorerClient;
  repoId: string;
  overview: GraphOverviewDto;
  prefs: ExplorerPreferences;
  showTooling: boolean;
  changeReview: ChangeReviewDto | null;
  onOpenPack: (opts: { title: string; locs?: Loc[]; symbolNames?: string[] }) => void;
  onShowOnDiagram: (nodeId: string) => void;
}

function matchPathToSubsystem(filePath: string, sub: GraphSubsystemDto): boolean {
  if (sub.filePaths.includes(filePath) || filePath === sub.label) return true;
  if (sub.label !== '(root)' && filePath.startsWith(`${sub.label}/`)) return true;
  return false;
}

export function BriefView({
  client,
  repoId,
  overview,
  prefs,
  showTooling,
  changeReview,
  onOpenPack,
  onShowOnDiagram,
}: BriefViewProps) {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [expandedData, setExpandedData] = useState<Record<string, GraphExpandDto>>({});
  const [expandingId, setExpandingId] = useState<string | null>(null);

  const projectedByNode = useMemo(() => {
    const map = new Map<string, DualBoundLabelDto>();
    for (const p of overview.projected ?? []) {
      map.set(p.graphNodeId, p);
    }
    return map;
  }, [overview]);

  const { visibleModules, editCounts } = useMemo(() => {
    const subs = overview.subsystems;
    const core = subs.filter((s) => !isToolingSubsystem(s));
    const list = showTooling || core.length < 2 ? subs.slice(0, 18) : core;

    const edits = new Map<string, number>();
    for (const cf of changeReview?.changedFiles ?? []) {
      for (const s of subs) {
        if (matchPathToSubsystem(cf.path, s) || cf.subsystem === s.label) {
          edits.set(s.id, (edits.get(s.id) ?? 0) + 1);
          break;
        }
      }
    }

    const ordered = [...list].sort((a, b) => {
      const aEntry = a.metrics.fanOut > a.metrics.fanIn ? 1 : 0;
      const bEntry = b.metrics.fanOut > b.metrics.fanIn ? 1 : 0;
      if (aEntry !== bEntry) return bEntry - aEntry;
      return b.fileCount - a.fileCount;
    });

    return { visibleModules: ordered, editCounts: edits };
  }, [overview, changeReview, showTooling]);

  const copyMap = useMemo(
    () => buildModuleCopyMap(visibleModules, overview.edges, projectedByNode, prefs.framing),
    [visibleModules, overview.edges, projectedByNode, prefs.framing],
  );

  const handleToggle = async (sub: GraphSubsystemDto) => {
    if (expandedId === sub.id) {
      setExpandedId(null);
      return;
    }
    setExpandedId(sub.id);
    if (expandedData[sub.id]) return;
    setExpandingId(sub.id);
    try {
      const res = await client.graphExpand({
        repoId,
        nodeId: sub.id,
        ...(prefs.framing === 'plain'
          ? { lens: { audience: 'plain' } }
          : prefs.framing === 'tech' && prefs.referenceTech
            ? { lens: { audience: 'engineer', referenceTech: prefs.referenceTech } }
            : {}),
      });
      setExpandedData((prev) => ({ ...prev, [sub.id]: res.expanded }));
    } catch {
      // Keep row open with static details
    } finally {
      setExpandingId((cur) => (cur === sub.id ? null : cur));
    }
  };

  return (
    <div className="ex-reading-wrap" data-testid="explorer-brief-view">
      <ol className="ex-reading-list">
        {visibleModules.map((sub, idx) => {
          const copy = copyMap.get(sub.id);
          if (!copy) return null;
          const edits = editCounts.get(sub.id) ?? 0;
          const isOpen = expandedId === sub.id;
          const detail = expandedData[sub.id];

          return (
            <li key={sub.id} className={`ex-reading-item ${isOpen ? 'is-open' : ''}`}>
              <button
                type="button"
                className="ex-reading-trigger"
                aria-expanded={isOpen}
                onClick={() => void handleToggle(sub)}
              >
                <span className="ex-reading-num mono">{String(idx + 1).padStart(2, '0')}</span>
                <div className="ex-reading-copy">
                  <div className="ex-reading-title-row">
                    <span className={`ex-reading-title ${copy.badgePath ? '' : 'mono'}`}>
                      {copy.displayTitle}
                    </span>
                    {copy.badgePath && <span className="ex-card-path mono">{copy.badgePath}</span>}
                    {copy.langBadge && <span className="ex-lang-tag mono">{copy.langBadge}</span>}
                    {edits > 0 && (
                      <span className="ex-status-pill mono" title={`${edits} local edits`}>
                        <span className="ex-status-dot is-dirty" aria-hidden="true" />
                        {edits}
                      </span>
                    )}
                  </div>
                  <p className="ex-reading-desc">
                    {copy.analog ? (
                      <>
                        Like <strong>{copy.analog}</strong> · {copy.summary}
                      </>
                    ) : (
                      copy.summary
                    )}
                  </p>
                  {copy.items.length > 0 && (
                    <div className="ex-reading-tags mono">
                      {copy.items.map((it) => (
                        <span key={it.pathPrefix} className="ex-reading-tag">
                          {it.label}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
                <span className="ex-reading-count mono">
                  {sub.fileCount} {sub.fileCount === 1 ? 'file' : 'files'}
                </span>
              </button>

              <div
                className={`ex-reading-expand-wrap ${isOpen ? 'is-open' : ''}`}
                aria-hidden={!isOpen || undefined}
                inert={!isOpen}
              >
                <div className="ex-reading-expand-inner">
                  <div className="ex-reading-expand">
                    {expandingId === sub.id && !detail ? (
                      <p className="ex-quiet" style={{ padding: '8px 18px', margin: 0 }}>
                        Loading files...
                      </p>
                    ) : detail && (detail.childFiles?.length ?? 0) > 0 ? (
                      <div className="ex-tray-files">
                        {(detail.childFiles ?? []).slice(0, 5).map((f) => {
                          const shortFile = f.path.startsWith(`${sub.label}/`)
                            ? f.path.slice(sub.label.length + 1)
                            : f.path;
                          return (
                            <button
                              key={f.id}
                              type="button"
                              className="ex-tray-file-btn mono ex-reading-file-btn"
                              onClick={() =>
                                onOpenPack({
                                  title: f.path,
                                  locs: [
                                    {
                                      path: f.path,
                                      startLine: 1,
                                      endLine: Math.min(80, Math.max(1, f.lines)),
                                    },
                                  ],
                                })
                              }
                            >
                              <span className="ex-truncate">{shortFile}</span>
                              <span className="ex-quiet">{f.lines.toLocaleString()} lines</span>
                            </button>
                          );
                        })}
                      </div>
                    ) : null}

                    <div className="ex-reading-actions">
                      <button
                        type="button"
                        className="ex-link-btn"
                        onClick={() => onShowOnDiagram(sub.id)}
                      >
                        Show on canvas
                      </button>
                      <span className="ex-dot-sep">·</span>
                      <button
                        type="button"
                        className="ex-link-btn"
                        onClick={() =>
                          onOpenPack({
                            title: copy.identity,
                            locs: detail?.contextPackHints.locs.slice(0, 6) ?? [sub.primaryLoc],
                            symbolNames: detail?.contextPackHints.symbolNames.slice(0, 6),
                          })
                        }
                      >
                        View code
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
