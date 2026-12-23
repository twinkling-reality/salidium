/**
 * Flush-docked right Inspector + Live Code Pane for the Explorer spatial canvas.
 *
 * Replaces the below-the-fold bottom tray so clicking any module or internal folder
 * frames the node on the canvas and shows its summary, clickable neighbor connections,
 * dirty files first, inline colored squircle actions, and live verified code in 1 click.
 */
import type { Loc } from '@salidium/views';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  type ChangeReviewDto,
  type ContextPackDto,
  type DiagnosticItemDto,
  type ExplorerClient,
  formatLocShort,
  type GraphEdgeDto,
  type GraphExpandDto,
  type GraphSubsystemDto,
} from '../../api/explorerClient.ts';
import { FileLangMark, FileNameLabel } from '../FileLangMark.tsx';
import { Icon } from '../Icon.tsx';
import { ActionSquircle } from './ActionSquircle.tsx';
import type { ModuleCardCopy } from './moduleCopy.ts';

export interface ModuleNeighborLink {
  id: string;
  label: string;
  direction: 'in' | 'out';
  edgeLabel?: string;
}

export interface ModuleInspectorPaneProps {
  client: ExplorerClient;
  repoId: string;
  sub: GraphSubsystemDto;
  copy: ModuleCardCopy;
  expanded: GraphExpandDto | null;
  loading: boolean;
  folderFilter: string | null;
  preferredFilePath?: string | null;
  preferredLine?: number | null;
  neighbors: ModuleNeighborLink[];
  changeReview?: ChangeReviewDto | null;
  diagnosticsForSub?: DiagnosticItemDto[];
  returnDrawerLabel?: string | null;
  onClearFolderFilter: () => void;
  onSelectNeighbor: (nodeId: string) => void;
  onClose: () => void;
  onTraceSymbol: (symbolName: string) => void;
  onOpenLocalEdits?: () => void;
  onOpenRepoHealth?: () => void;
  onOpenHistory?: (subsystemLabel: string) => void;
  onOpenPack: (opts: { title: string; locs?: Loc[]; symbolNames?: string[] }) => void;
}

export function ModuleInspectorPane({
  client,
  repoId,
  sub,
  copy,
  expanded,
  loading,
  folderFilter,
  preferredFilePath = null,
  preferredLine = null,
  neighbors,
  changeReview = null,
  diagnosticsForSub = [],
  returnDrawerLabel = null,
  onClearFolderFilter,
  onSelectNeighbor,
  onClose,
  onTraceSymbol,
  onOpenLocalEdits,
  onOpenRepoHealth,
  onOpenHistory,
  onOpenPack,
}: ModuleInspectorPaneProps) {
  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null);
  const [slicePack, setSlicePack] = useState<ContextPackDto | null>(null);
  const [sliceLoading, setSliceLoading] = useState<boolean>(false);
  const [sliceShown, setSliceShown] = useState<Loc[]>([]);
  const [copied, setCopied] = useState<boolean>(false);

  const changedFileMap = useMemo(() => {
    const map = new Map<string, { status: string; added: number; removed: number; loc: Loc }>();
    for (const cf of changeReview?.changedFiles ?? []) {
      map.set(cf.path, {
        status: cf.status,
        added: cf.addedLines,
        removed: cf.removedLines,
        loc: cf.loc,
      });
    }
    return map;
  }, [changeReview]);

  const allChildFiles = expanded?.childFiles ?? [];
  const filteredFiles = useMemo(() => {
    const base = folderFilter
      ? allChildFiles.filter((f) => f.path.startsWith(folderFilter))
      : allChildFiles;
    const pool = base.length > 0 ? base : allChildFiles;
    // Float dirty files and any deep-linked preferred file to the top automatically.
    return [...pool].sort((a, b) => {
      if (preferredFilePath && a.path === preferredFilePath) return -1;
      if (preferredFilePath && b.path === preferredFilePath) return 1;
      const aDirty = changedFileMap.has(a.path) ? 1 : 0;
      const bDirty = changedFileMap.has(b.path) ? 1 : 0;
      if (aDirty !== bDirty) return bDirty - aDirty;
      return b.lines - a.lines;
    });
  }, [allChildFiles, folderFilter, preferredFilePath, changedFileMap]);

  const shownFiles = filteredFiles.slice(0, 6);
  const dirtyCountInSub = useMemo(() => {
    let n = 0;
    for (const cf of changeReview?.changedFiles ?? []) {
      if (
        cf.subsystem === sub.label ||
        cf.subsystem === sub.id ||
        cf.path === sub.label ||
        cf.path.startsWith(`${sub.label}/`)
      ) {
        n++;
      }
    }
    return n;
  }, [changeReview, sub.id, sub.label]);

  // Reset picked file when switching module, folder filter, or deep-linked target.
  useEffect(() => {
    void sub.id;
    void folderFilter;
    if (preferredFilePath) {
      setSelectedFilePath(preferredFilePath);
      return;
    }
    setSelectedFilePath(shownFiles[0]?.path ?? sub.primaryLoc.path);
  }, [sub.id, folderFilter, preferredFilePath, shownFiles[0]?.path, sub.primaryLoc.path]);

  const activeFile = useMemo(
    () => filteredFiles.find((f) => f.path === selectedFilePath) ?? shownFiles[0] ?? null,
    [filteredFiles, selectedFilePath, shownFiles],
  );

  const activeLoc: Loc = useMemo(() => {
    if (preferredFilePath && selectedFilePath === preferredFilePath) {
      return {
        path: preferredFilePath,
        startLine: preferredLine ? Math.max(1, preferredLine - 8) : 1,
        endLine: preferredLine ? preferredLine + 24 : 48,
      };
    }
    const dirty = selectedFilePath ? changedFileMap.get(selectedFilePath) : undefined;
    if (dirty) return dirty.loc;
    if (activeFile) {
      return {
        path: activeFile.path,
        startLine: 1,
        endLine: Math.min(48, Math.max(1, activeFile.lines)),
      };
    }
    return sub.primaryLoc;
  }, [
    preferredFilePath,
    preferredLine,
    selectedFilePath,
    changedFileMap,
    activeFile,
    sub.primaryLoc,
  ]);

  // Auto-load real verified code slice in 1 click whenever active file changes.
  useEffect(() => {
    let cancelled = false;
    setSliceLoading(true);
    setCopied(false);
    void client
      .contextPack({
        repoId,
        locs: [activeLoc],
        budgetTokens: 900,
      })
      .then((res) => {
        if (!cancelled) {
          setSlicePack(res.pack);
          setSliceShown(res.pack.locs);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setSlicePack(null);
          setSliceShown([]);
        }
      })
      .finally(() => {
        if (!cancelled) setSliceLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [client, repoId, activeLoc]);

  const handlePackMore = useCallback(async () => {
    if (!slicePack) return;
    setSliceLoading(true);
    try {
      const res = await client.contextPack({
        repoId,
        locs: [activeLoc],
        alreadyShown: sliceShown,
        budgetTokens: 900,
      });
      setSlicePack((prev) =>
        prev
          ? {
              ...res.pack,
              text: [prev.text, res.pack.text].filter(Boolean).join('\n\n'),
              ranges: [...prev.ranges, ...res.pack.ranges],
              locs: [...prev.locs, ...res.pack.locs],
              tokens: prev.tokens + res.pack.tokens,
              dedupedLines: prev.dedupedLines + res.pack.dedupedLines,
            }
          : res.pack,
      );
      setSliceShown((prev) => [...prev, ...res.pack.locs]);
    } catch {
      // Non-blocking
    } finally {
      setSliceLoading(false);
    }
  }, [client, repoId, activeLoc, slicePack, sliceShown]);

  const handleCopySlice = useCallback(async () => {
    if (!slicePack?.text) return;
    try {
      await navigator.clipboard.writeText(slicePack.text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard may be unavailable in headless contexts
    }
  }, [slicePack]);

  const firstSymbol =
    activeFile?.declarations[0]?.name ??
    shownFiles.find((f) => f.declarations.length > 0)?.declarations[0]?.name;

  const soundnessText = expanded
    ? expanded.soundness.backend === 'compiler' &&
      expanded.soundness.buildComplete &&
      expanded.soundness.openSites === 0
      ? 'Checked end to end (open: 0)'
      : expanded.soundness.backend === 'compiler'
        ? `Partial proof (${expanded.soundness.openSites.toLocaleString()} open paths)`
        : 'Syntax index (best-effort match)'
    : null;
  const isPartial = Boolean(
    expanded &&
      (expanded.soundness.backend !== 'compiler' ||
        !expanded.soundness.buildComplete ||
        expanded.soundness.openSites > 0),
  );

  const openFullSlice = () => {
    if (expanded?.contextPackHints.locs.length || expanded?.contextPackHints.symbolNames.length) {
      onOpenPack({
        title: copy.identity,
        locs: [activeLoc, ...expanded.contextPackHints.locs.slice(0, 4)],
        symbolNames: expanded.contextPackHints.symbolNames,
      });
    } else {
      onOpenPack({ title: copy.identity, locs: [activeLoc] });
    }
  };

  return (
    <aside
      className="ex-inspector-pane"
      aria-label={`Details for ${copy.identity}`}
      data-testid="explorer-node-inspector"
    >
      <div key={`${sub.id}:${folderFilter ?? ''}`} className="ex-inspector-inner">
        <div className="ex-inspector-head">
          <div className="ex-inspector-title-group">
            {returnDrawerLabel && (
              <button type="button" className="ex-drawer-back" onClick={onClose}>
                <span aria-hidden="true">←</span>
                <span>Back to {returnDrawerLabel}</span>
              </button>
            )}
            <div className="ex-inspector-title-row">
              <h2 className={`ex-inspector-title ${copy.badgePath ? '' : 'mono'}`}>
                {copy.displayTitle}
              </h2>
              <span className="ex-tray-id mono" data-testid="inspector-engineering-identity">
                {folderFilter ? folderFilter.replace(/\/$/, '') : copy.identity}
              </span>
              {folderFilter && (
                <button type="button" className="ex-link-btn" onClick={onClearFolderFilter}>
                  Show all
                </button>
              )}
            </div>
            {soundnessText && (
              <span
                className={`ex-soundness-inline ${isPartial ? 'is-partial' : ''}`}
                data-testid="soundness-badge"
              >
                <svg
                  width="16"
                  height="4"
                  viewBox="0 0 16 4"
                  aria-hidden="true"
                  className="ex-soundness-svg"
                >
                  <line
                    x1="0"
                    y1="2"
                    x2="16"
                    y2="2"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeDasharray={isPartial ? '3.5 2.5' : undefined}
                  />
                </svg>
                <span className="mono">{soundnessText}</span>
              </span>
            )}
          </div>

          <button
            type="button"
            className="btn btn-icon"
            onClick={onClose}
            aria-label="Close details"
          >
            <Icon name="close" />
          </button>
        </div>

        {/* Plain-English attuned cue with restrained inline squircles (primary Glacier Blue + calm Studio Graphite) */}
        <p className="ex-inspector-cue">
          {dirtyCountInSub > 0 ? (
            <>
              {dirtyCountInSub} uncommitted {dirtyCountInSub === 1 ? 'edit' : 'edits'} here.{' '}
            </>
          ) : diagnosticsForSub.length > 0 ? (
            <>
              {diagnosticsForSub.length} structural{' '}
              {diagnosticsForSub.length === 1 ? 'finding' : 'findings'} here.{' '}
            </>
          ) : (
            <>{copy.summary} </>
          )}
          <span className="ex-inline-unit">
            Use&nbsp;
            {firstSymbol ? (
              <ActionSquircle
                label="trace flow"
                explanation={`Follow calls starting from ${firstSymbol} directly on the map.`}
                tone="spatial"
                icon="flow"
                onClick={() => onTraceSymbol(firstSymbol)}
                testId="inspector-trace-btn"
              />
            ) : (
              <ActionSquircle
                label="expand slice"
                explanation="Open a larger code slice drawer for this module."
                tone="spatial"
                icon="record"
                onClick={openFullSlice}
                testId="inspector-expand-slice-btn"
              />
            )}
            {dirtyCountInSub > 0 && onOpenLocalEdits
              ? ','
              : diagnosticsForSub.length > 0 && onOpenRepoHealth
                ? ','
                : !onOpenHistory
                  ? '.'
                  : ''}
          </span>
          {dirtyCountInSub > 0 && onOpenLocalEdits && (
            <>
              {' '}
              <span className="ex-inline-unit">
                <ActionSquircle
                  label="inspect diff"
                  explanation="Open local edits, contract changes, and affected tests."
                  tone="neutral"
                  icon="diff"
                  onClick={onOpenLocalEdits}
                />
                {diagnosticsForSub.length > 0 && onOpenRepoHealth ? ',' : onOpenHistory ? ',' : '.'}
              </span>
            </>
          )}
          {diagnosticsForSub.length > 0 && onOpenRepoHealth && (
            <>
              {' '}
              <span className="ex-inline-unit">
                <ActionSquircle
                  label="check risks"
                  explanation="Inspect boundary dataflow traces and structural findings."
                  tone="neutral"
                  icon="pulse"
                  onClick={onOpenRepoHealth}
                />
                {onOpenHistory ? ',' : '.'}
              </span>
            </>
          )}
          {onOpenHistory && (
            <>
              {' or '}
              <span className="ex-inline-unit">
                <ActionSquircle
                  label="view history"
                  explanation={`Filter past coding sessions that touched ${copy.identity}.`}
                  tone="neutral"
                  icon="history"
                  onClick={() => onOpenHistory(sub.label)}
                  testId="filter-drift-sessions-btn"
                />
                .
              </span>
            </>
          )}
        </p>

        {/* Clickable neighbor connections: glide camera directly along wires */}
        {neighbors.length > 0 && (
          <div className="ex-inspector-section">
            <div className="ex-inspector-section-head">
              <span className="ex-inspector-kicker">Connected modules</span>
            </div>
            <div className="ex-neighbor-row">
              {neighbors.slice(0, 6).map((nb) => (
                <button
                  key={`${nb.direction}-${nb.id}`}
                  type="button"
                  className="ex-neighbor-chip"
                  onClick={() => onSelectNeighbor(nb.id)}
                  title={`Focus ${nb.label} on the map`}
                >
                  <span className="ex-neighbor-dir mono" aria-hidden="true">
                    {nb.direction === 'in' ? '←' : '→'}
                  </span>
                  <span>{nb.label}</span>
                  {nb.edgeLabel && <span className="ex-neighbor-edge mono">{nb.edgeLabel}</span>}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Files list (dirty files float to top; click any row to load its live code right below) */}
        <div className="ex-inspector-section">
          <div className="ex-inspector-section-head">
            <span className="ex-inspector-kicker">
              {folderFilter ? `Files in ${folderFilter.replace(/\/$/, '')}` : 'Files'}
            </span>
            {filteredFiles.length > shownFiles.length && (
              <span className="ex-quiet mono">
                +{filteredFiles.length - shownFiles.length} more
              </span>
            )}
          </div>

          {loading ? (
            <div className="ex-inspector-loading ex-quiet">Loading files...</div>
          ) : shownFiles.length > 0 ? (
            <div className="ex-inspector-files">
              {shownFiles.map((f) => {
                const rel =
                  sub.label !== 'root' && f.path.startsWith(`${sub.label}/`)
                    ? f.path.slice(sub.label.length + 1)
                    : f.path;
                const firstDecl = f.declarations[0];
                const dirty = changedFileMap.get(f.path);
                const isPicked = activeFile?.path === f.path;
                return (
                  <div
                    key={f.id}
                    className={`ex-inspector-file-row ${isPicked ? 'is-active' : ''}`}
                  >
                    <button
                      type="button"
                      className="ex-inspector-file-btn mono"
                      onClick={() => setSelectedFilePath(f.path)}
                      aria-current={isPicked ? 'true' : undefined}
                    >
                      <FileLangMark path={f.path} />
                      <span className="ex-truncate">
                        <FileNameLabel name={rel} path={f.path} />
                      </span>
                    </button>
                    <span className="ex-tray-file-lines mono">
                      {dirty ? `+${dirty.added}/-${dirty.removed}` : `${f.lines.toLocaleString()}L`}
                    </span>
                    {firstDecl && (
                      <button
                        type="button"
                        className="ex-tray-file-trace"
                        onClick={() => onTraceSymbol(firstDecl.name)}
                        title={`Trace ${firstDecl.name} on map`}
                        data-testid="trace-symbol-btn"
                      >
                        Trace
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="ex-inspector-loading ex-quiet">
              {sub.fileCount} {sub.fileCount === 1 ? 'file' : 'files'} indexed.
            </div>
          )}
        </div>

        {/* 1-click Live Code Slice directly inside the docked pane */}
        <div className="ex-inspector-code-well" data-testid="inspector-live-code">
          <div className="ex-inspector-code-head">
            <span className="ex-inspector-code-loc mono">{formatLocShort(activeLoc)}</span>
            <div className="ex-inspector-code-actions">
              {slicePack && (
                <button
                  type="button"
                  className="ex-mini-btn"
                  onClick={() => void handlePackMore()}
                  disabled={sliceLoading}
                >
                  More
                </button>
              )}
              <button
                type="button"
                className="ex-mini-btn"
                onClick={() => void handleCopySlice()}
                disabled={!slicePack?.text}
              >
                {copied ? 'Copied' : 'Copy'}
              </button>
              <button
                type="button"
                className="ex-mini-btn is-primary"
                onClick={openFullSlice}
                data-testid="inspector-open-pack-btn"
              >
                Full slice
              </button>
            </div>
          </div>

          {sliceLoading && !slicePack ? (
            <div className="ex-inspector-code-empty ex-quiet">Loading verified code...</div>
          ) : slicePack?.text ? (
            <pre
              className="ex-inspector-pre"
              // biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable code well requires keyboard focus
              tabIndex={0}
            >
              {slicePack.text}
            </pre>
          ) : (
            <div className="ex-inspector-code-empty ex-quiet">
              Select a file above to inspect its verified source lines.
            </div>
          )}
        </div>
      </div>
    </aside>
  );
}

/** Computes clickable upstream/downstream neighbors for a module from overview edges. */
export function buildModuleNeighbors(
  nodeId: string,
  subsystems: readonly GraphSubsystemDto[],
  edges: readonly GraphEdgeDto[],
  titleFor: (id: string) => string,
): ModuleNeighborLink[] {
  const seen = new Set<string>();
  const out: ModuleNeighborLink[] = [];
  const validIds = new Set(subsystems.map((s) => s.id));
  for (const e of edges) {
    if (e.from === nodeId && e.to !== nodeId && validIds.has(e.to)) {
      const k = `out:${e.to}`;
      if (!seen.has(k)) {
        seen.add(k);
        out.push({ id: e.to, label: titleFor(e.to), direction: 'out', edgeLabel: e.label });
      }
    } else if (e.to === nodeId && e.from !== nodeId && validIds.has(e.from)) {
      const k = `in:${e.from}`;
      if (!seen.has(k)) {
        seen.add(k);
        out.push({ id: e.from, label: titleFor(e.from), direction: 'in', edgeLabel: e.label });
      }
    }
  }
  return out;
}
