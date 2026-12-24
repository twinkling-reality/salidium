import {
  beganAfter,
  byLines,
  checkableFiles,
  composeCanvasSpec,
  countedFiles,
  type FileRow,
  isUnchecked,
  lineDelta,
  nothingToCheck,
  openFailures,
  type SessionDeltaSummary,
  type SessionView,
  type SteeringActionKind,
  type SteeringIntent,
  totalLines,
} from '@salidium/core';
import type { FileLink } from '@salidium/project-map';
import { useCallback, useMemo, useState } from 'react';
import type { UiExecutionLinks } from '../../api/client.ts';
import { basename, commonDir, dirname, shortHome, shortPath, timeOfDay } from '../../lib/format.ts';
import { checkResult, fileVerificationBadge, outcomeGlyph } from '../../lib/outcome.ts';
import {
  entrypointMeta,
  providerIcon,
  providerKey,
  providerLabel,
} from '../../lib/providerLabel.ts';
import {
  cleanModelLabel,
  coveragePercent,
  NO_EDITS_RECORDED,
  partitionFiles,
} from '../../lib/sessionHygiene.ts';
import type { CanvasStyleConfig } from '../../lib/visualPresets.ts';
import type { CanvasDensity } from '../../store/appStore.ts';
import { CheckNote, OfAnotherSession, StillFailing } from '../CheckNote.tsx';
import { FileLines, FileSource } from '../FileFacts.tsx';
import { FileLangMark, FileNameLabel } from '../FileLangMark.tsx';
import { Icon, type IconName } from '../Icon.tsx';
import { Loading } from '../Loading.tsx';
import { InlineEvidencePopover, type InlineInspectionTarget } from './InlineEvidencePopover.tsx';
import { ProjectMapTopologySection } from './ProjectMapTopologySection.tsx';
import { TypographicBrief } from './TypographicBrief.tsx';

export interface ModuleCluster {
  name: string;
  files: FileRow[];
  linesAdded: number;
  linesRemoved: number;
  linesUnknown?: true;
  verifiedCount: number;
  /** Files the count is out of: not the ones that only a command names. */
  countedCount: number;
}

/** The first two folders of a path, as the name of a group. */
const topFolders = (path: string) => dirname(path).split('/').filter(Boolean).slice(0, 2).join('/');

/** The folder of a file that stands directly in the folder shared by all of them. */
function sharedFolder(path: string, cwd: string): string {
  const inside = shortPath(path, cwd);
  // Outside the working folder there is no root to count from.
  const outside = /^(\/|[A-Za-z]:)/.test(inside);
  return (outside ? basename(dirname(inside)) : topFolders(inside)) || 'root';
}

export function groupFilesIntoClusters(files: FileRow[], cwd: string): ModuleCluster[] {
  const root = commonDir(files.map((f) => f.path));
  const map = new Map<string, FileRow[]>();
  for (const file of files) {
    const below = root ? topFolders(file.path.slice(root.length)) : '';
    const bucket = below || sharedFolder(file.path, cwd);
    const list = map.get(bucket) ?? [];
    list.push(file);
    map.set(bucket, list);
  }
  return [...map.entries()]
    .map(([name, group]) => ({
      name,
      files: [...group].sort(byLines),
      ...totalLines(group),
      verifiedCount: group.filter((f) => f.verifiedAfter && !f.aside).length,
      countedCount: group.filter((f) => !f.aside).length,
    }))
    .sort((a, b) => byLines({ ...a, path: a.name }, { ...b, path: b.name }));
}

interface ToolMixItem {
  key: string;
  label: string;
  icon: IconName;
  count: number;
}

function deriveToolMix(view: SessionView): ToolMixItem[] {
  let commands = 0;
  let edits = 0;
  let reads = 0;
  let searches = 0;
  let subagents = 0;
  let web = 0;
  let mcp = 0;
  let plans = 0;

  for (const turn of view.turns) {
    for (const act of turn.activities) {
      switch (act.kind) {
        case 'command':
          commands += 1;
          break;
        case 'fileEdit':
        case 'fileWrite':
          edits += 1;
          break;
        case 'fileRead':
          reads += 1;
          break;
        case 'search':
          searches += 1;
          break;
        case 'subagent':
          subagents += 1;
          break;
        case 'webFetch':
        case 'webSearch':
          web += 1;
          break;
        case 'mcp':
          mcp += 1;
          break;
        case 'plan':
          plans += 1;
          break;
        default:
          break;
      }
    }
  }

  commands = Math.max(commands, view.changes.commands.length);
  // Without a turn no call is in the view, and only the files say that something was edited.
  if (view.turns.length === 0) {
    const calls = new Set(view.changes.commands.map((command) => command.callId));
    for (const file of view.changes.files)
      if (!calls.has(file.lastCallId)) edits += file.changeCount;
  }
  subagents = Math.max(subagents, view.subagents.length);

  const items: ToolMixItem[] = [
    { key: 'terminal', label: 'Terminal', icon: 'terminal', count: commands },
    { key: 'edit', label: 'Edit', icon: 'edit', count: edits },
    { key: 'read', label: 'Read', icon: 'record', count: reads },
    { key: 'search', label: 'Search', icon: 'search', count: searches },
    { key: 'subagent', label: 'Subagent', icon: 'delegate', count: subagents },
    { key: 'web', label: 'Web', icon: 'globe', count: web },
    { key: 'mcp', label: 'MCP', icon: 'mcp', count: mcp },
    { key: 'plan', label: 'Plan', icon: 'plan', count: plans },
  ];
  return items.filter((item) => item.count > 0);
}

function FlowConnectorSvg() {
  return (
    <div className="sys-connector" aria-hidden="true">
      <svg className="sys-connector-svg" viewBox="0 0 28 32" fill="none" aria-hidden="true">
        <circle cx="3" cy="16" r="2.2" fill="currentColor" />
        <path
          d="M 5 16 L 22 16"
          stroke="currentColor"
          strokeWidth="1.35"
          strokeDasharray="2.5 2.5"
        />
        <path
          d="M 19 12 L 25 16 L 19 20"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </div>
  );
}

/** The entries of a list that it does not show. */
function More({ count }: { count: number }) {
  return count > 0 && <span className="sys-cluster-more">+{count} more</span>;
}

function FailureCausalChainSection({
  view,
  cwd,
  onRef,
}: {
  view: SessionView;
  cwd: string;
  onRef: (ref: string) => void;
}) {
  const failingRuns = openFailures(view.verified.runs);
  const [latestFail] = failingRuns;
  if (!latestFail) return null;

  const editedBefore = countedFiles(view.changes.files).filter(
    (file) =>
      file.firstChangedAt < (latestFail.startedAt ?? latestFail.at) ||
      beganAfter(latestFail, file) ||
      // Written by the failing command itself and edited again since: nothing says any more
      // whether it was before the check, so it is named.
      (file.firstChangedAt === latestFail.at && file.lastCallId !== latestFail.callId),
  );

  return (
    <section
      className="dil-failure-chain"
      aria-label="Failing check details"
      data-dil-block="failure-chain"
    >
      <div className="dil-failure-head">
        <span className="dil-failure-badge">Failing Check</span>
        <span className="mono where-quiet">
          {failingRuns.length} failing {failingRuns.length === 1 ? 'check' : 'checks'}
        </span>
      </div>
      <div className="sys-grid dil-failure-grid">
        <div className="sys-tier">
          <h4 className="sys-stack-label">1. Edited Before Failure ({editedBefore.length})</h4>
          <div className="sys-stack">
            {editedBefore.slice(0, 4).map((file) => (
              <button
                key={file.path}
                type="button"
                className="sys-node-btn is-outcome-partial"
                onClick={() => onRef(file.lastCallId)}
                title={shortPath(file.path, cwd)}
              >
                <span className="sys-node-glyph" aria-hidden="true">
                  ~
                </span>
                <span className="sys-node-name mono">{basename(file.path)}</span>
                <span className="sys-node-meta mono num">
                  <FileLines counts={file} />
                </span>
              </button>
            ))}
            <More count={editedBefore.length - 4} />
          </div>
        </div>

        <FlowConnectorSvg />

        <div className="sys-tier">
          <h4 className="sys-stack-label">2. Failing Command</h4>
          <div className="sys-stack">
            {failingRuns.slice(0, 3).map((run) => (
              <button
                key={run.id}
                type="button"
                className="sys-node-btn is-outcome-fail"
                onClick={() => onRef(run.callId)}
                title={run.command}
              >
                <span className="sys-node-glyph" aria-hidden="true">
                  {outcomeGlyph(run.outcome)}
                </span>
                <span className="sys-node-name mono">{run.command}</span>
                <span className="sys-node-meta mono">
                  {run.counts?.failed !== undefined ? `${run.counts.failed} failed` : run.outcome}
                </span>
              </button>
            ))}
            <More count={failingRuns.length - 3} />
          </div>
        </div>

        <FlowConnectorSvg />

        <div className="sys-tier">
          <h4 className="sys-stack-label">3. Error Output</h4>
          <CheckNote note={latestFail.note} />
          {(latestFail.failureExcerpt || !latestFail.note) && (
            <div className="dil-failure-excerpt mono">
              {latestFail.failureExcerpt
                ? latestFail.failureExcerpt.slice(0, 220)
                : `${latestFail.label} exited with failure status.`}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

export function SystemArchitectureLens({
  view,
  provider,
  entrypoint,
  cwd,
  displayedExplanation,
  density = 'files',
  showBlastRadius = true,
  showVerification = true,
  detailLevel = 'standard',
  delta,
  steeringIntents,
  externalBrushedPaths,
  activeBrushFile,
  pinnedFile,
  onHoverFile,
  onPinFile,
  onAddSteeringIntent,
  styleConfig,
  past = false,
  executionLinks: links,
  loadingLinks,
  linksError,
  onRetryLinks,
  onAllowRepository,
  allowingRepository,
  allowError,
  onOpenStandaloneBrief,
  onRef,
}: {
  view: SessionView;
  provider: string;
  entrypoint?: string;
  cwd: string;
  displayedExplanation?: SessionView['explained'];
  density?: CanvasDensity;
  showBlastRadius?: boolean;
  showVerification?: boolean;
  detailLevel?: 'summary' | 'standard' | 'full';
  delta?: SessionDeltaSummary | null;
  steeringIntents?: ReadonlyArray<SteeringIntent>;
  externalBrushedPaths?: ReadonlySet<string> | null;
  activeBrushFile?: string | null;
  pinnedFile?: string | null;
  onHoverFile?: (path: string | null) => void;
  onPinFile?: (path: string | null) => void;
  onAddSteeringIntent?: (intent: {
    action: SteeringActionKind;
    targetPath: string;
    viaPath?: string;
  }) => void;
  styleConfig: CanvasStyleConfig;
  /** The view is of an earlier moment, for which there are no links. */
  past?: boolean;
  executionLinks?: UiExecutionLinks;
  loadingLinks: boolean;
  linksError: boolean;
  onRetryLinks: () => void;
  onAllowRepository?: (root: string) => void;
  allowingRepository?: string;
  allowError?: string;
  onOpenStandaloneBrief?: () => void;
  onRef: (ref: string) => void;
}) {
  const [hoveredPath, setHoveredPath] = useState<string | null>(null);
  const [localPinnedPath, setLocalPinnedPath] = useState<string | null>(null);
  const [hoveredPaths, setHoveredPaths] = useState<ReadonlySet<string> | null>(null);
  const [inspectionTarget, setInspectionTarget] = useState<InlineInspectionTarget | null>(null);

  const effectivePinnedFile = pinnedFile !== undefined ? pinnedFile : localPinnedPath;
  const effectiveHoverFile = effectivePinnedFile ?? activeBrushFile ?? hoveredPath;
  const effectiveBrushedPaths = hoveredPaths ?? externalBrushedPaths ?? null;

  const handleHoverFile = useCallback(
    (path: string | null) => {
      setHoveredPath(path);
      onHoverFile?.(path);
    },
    [onHoverFile],
  );

  const handlePinFile = useCallback(
    (path: string | null) => {
      if (onPinFile) {
        onPinFile(path);
      } else {
        setLocalPinnedPath((prev) => (prev === path ? null : path));
      }
    },
    [onPinFile],
  );

  const handleHoverPaths = useCallback(
    (paths: ReadonlyArray<string> | null) => {
      setHoveredPaths(paths && paths.length > 0 ? new Set(paths) : null);
      const first = paths?.[0] ?? null;
      setHoveredPath(first);
      onHoverFile?.(first);
    },
    [onHoverFile],
  );

  const fileLinkByPath = useMemo(() => {
    const map = new Map<string, FileLink>();
    if (!links) return map;
    for (const fl of links.files) {
      map.set(fl.path, fl);
      if (fl.relativePath) {
        map.set(fl.relativePath, fl);
        if (fl.repository) {
          map.set(`${fl.repository.replace(/\/+$/, '')}/${fl.relativePath}`, fl);
        }
      }
    }
    return map;
  }, [links]);

  const { repoFiles } = useMemo(
    () => partitionFiles(view.changes.files, cwd),
    [view.changes.files, cwd],
  );
  const displayedFiles = repoFiles.length > 0 ? repoFiles : view.changes.files;
  const cleanedOverviewModel = cleanModelLabel(view.strip.model);
  const clusters = useMemo(
    () => groupFilesIntoClusters(displayedFiles, cwd),
    [displayedFiles, cwd],
  );
  const checks = view.verified.summary;
  const openReviews = useMemo(
    () => view.review.groups.filter((g) => g.severity !== 'info'),
    [view.review.groups],
  );
  const toolMix = useMemo(() => deriveToolMix(view), [view]);
  const ep = entrypointMeta(entrypoint);
  const verifiedFilesCount = useMemo(
    () => checkableFiles(displayedFiles).filter((f) => f.verifiedAfter).length,
    [displayedFiles],
  );
  const unneeded = nothingToCheck(displayedFiles, view.changes)?.because;
  const totalFilesCount = checkableFiles(displayedFiles).length;
  const verifiedPct = coveragePercent(view, verifiedFilesCount, totalFilesCount);
  const specView = useMemo<SessionView>(() => {
    if (repoFiles.length === 0 || repoFiles.length >= view.changes.files.length) return view;
    const repoPaths = new Set(repoFiles.map((f) => f.path));
    return {
      ...view,
      strip: {
        ...view.strip,
        filesChanged: repoFiles.length,
        linesAdded: repoFiles.reduce((sum, f) => sum + f.linesAdded, 0),
        linesRemoved: repoFiles.reduce((sum, f) => sum + f.linesRemoved, 0),
      },
      changes: {
        ...view.changes,
        files: repoFiles,
      },
      verified: {
        ...view.verified,
        unverifiedFiles: view.verified.unverifiedFiles.filter((p) => repoPaths.has(p)),
      },
    };
  }, [view, repoFiles]);
  const canvasSpec = useMemo(
    () =>
      composeCanvasSpec(specView, {
        links,
        explanation: displayedExplanation,
        delta,
        crossLaneOverlaps: links?.crossLaneOverlaps,
        freshness: links?.freshness,
      }),
    [specView, links, displayedExplanation, delta],
  );
  const hasFailureChain = canvasSpec.blocks.some((b) => b.kind === 'failure-chain');
  const hasMappedTopology =
    showBlastRadius &&
    styleConfig.sections.codeMap &&
    Boolean(links?.repositories.some((r) => r.status === 'mapped')) &&
    Boolean(links?.files.some((f) => f.status === 'linked'));
  const showModulesTier = !hasMappedTopology || styleConfig.sections.editedFilesSummary;

  let nextSectionNum = 1;
  const agentIdx = styleConfig.sections.agentAndTools
    ? String(nextSectionNum++).padStart(2, '0')
    : '01';
  const modulesIdx = showModulesTier ? String(nextSectionNum++).padStart(2, '0') : '02';
  const checksIdx = styleConfig.sections.checksAndReview
    ? String(nextSectionNum++).padStart(2, '0')
    : '03';
  const codeMapIdx = String(nextSectionNum++).padStart(2, '0');

  return (
    <section className="ex canvas-diagram" aria-label="Session overview diagram">
      <h2 className="sr-only">Overview</h2>

      {styleConfig.sections.briefLead !== false && canvasSpec.brief && (
        <TypographicBrief
          view={view}
          brief={canvasSpec.brief}
          mode="lead"
          displayedExplanation={displayedExplanation}
          hoveredPath={effectiveHoverFile}
          hoveredPaths={effectiveBrushedPaths}
          pinnedFile={effectivePinnedFile}
          onHoverPath={handleHoverFile}
          onHoverFile={handleHoverFile}
          onHoverPaths={handleHoverPaths}
          onPinFile={handlePinFile}
          onInspectToken={(token) => setInspectionTarget({ kind: 'token', token })}
          onRef={onRef}
          onOpenStandaloneBrief={onOpenStandaloneBrief}
        />
      )}

      {inspectionTarget && (
        <InlineEvidencePopover
          target={inspectionTarget}
          view={view}
          links={links}
          delta={delta}
          cwd={cwd}
          onClose={() => setInspectionTarget(null)}
          onRef={onRef}
          onAddSteeringIntent={onAddSteeringIntent}
          onSelectPath={(path) => {
            handleHoverPaths([path]);
            setInspectionTarget({
              kind: 'node',
              nodeKind: 'modified',
              path,
            });
          }}
        />
      )}

      {hasFailureChain && <FailureCausalChainSection view={view} cwd={cwd} onRef={onRef} />}

      {(styleConfig.sections.agentAndTools ||
        showModulesTier ||
        styleConfig.sections.checksAndReview) && (
        <div className={`sys-grid ${!showModulesTier ? 'is-compact-context' : ''}`}>
          {styleConfig.sections.agentAndTools && (
            <div className="sys-tier is-actors">
              <h3 className="sys-tier-title" data-index={agentIdx}>
                Agent and tools
              </h3>
              <div className="sys-card is-primary" data-provider={providerKey(provider)}>
                <div className="sys-card-top">
                  <span className="sys-badge has-ico" data-provider={providerKey(provider)}>
                    <Icon name={providerIcon(provider)} />
                    Agent
                  </span>
                  {ep && (
                    <span
                      className="sys-surface-badge"
                      data-surface={ep.key}
                      data-tint-role={ep.tintRole}
                      title={`Surface: ${ep.label}`}
                    >
                      <Icon name={ep.icon} />
                      <span>{ep.label}</span>
                    </span>
                  )}
                </div>
                <strong className="sys-card-title">{providerLabel(provider)}</strong>
                {cleanedOverviewModel && (
                  <span className="sys-card-sub has-ico mono">
                    <Icon name="model" />
                    <span>{cleanedOverviewModel}</span>
                  </span>
                )}
                <span className="sys-card-meta">
                  {view.turns.length} {view.turns.length === 1 ? 'turn' : 'turns'} ·{' '}
                  {view.changes.commands.length}{' '}
                  {view.changes.commands.length === 1 ? 'command' : 'commands'}
                </span>
              </div>

              {toolMix.length > 0 && (
                <div className="sys-stack">
                  <span className="sys-stack-label">Tools used</span>
                  <div className="sys-tool-mix">
                    {toolMix.map((tool) => (
                      <span key={tool.key} className="sys-tool-chip">
                        <Icon name={tool.icon} />
                        <span>{tool.label}</span>
                        <span className="sys-tool-count num">{tool.count}</span>
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {view.subagents.length > 0 && (
                <div className="sys-stack">
                  <span className="sys-stack-label">Subagents ({view.subagents.length})</span>
                  {view.subagents.slice(0, 6).map((sub) => (
                    <button
                      key={sub.id}
                      type="button"
                      className="sys-node-btn"
                      onClick={() => onRef(sub.eventId)}
                    >
                      <span className="sys-node-kind">{sub.agentType || 'subagent'}</span>
                      <span className="sys-node-name">{sub.description || sub.id}</span>
                      <span className="sys-node-meta num">{sub.toolCalls} calls</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {showModulesTier && (
            <>
              {styleConfig.sections.agentAndTools && <FlowConnectorSvg />}

              <div className="sys-tier is-modules">
                <h3 className="sys-tier-title" data-index={modulesIdx}>
                  {displayedFiles.length === 1 ? 'Edited file' : 'Edited files'}
                  {` (${view.changes.atLeast ? 'at least ' : ''}${displayedFiles.length})`}
                </h3>
                {clusters.length === 0 ? (
                  <div className="sys-card is-muted">
                    <strong className="sys-card-title">
                      {view.changes.unrecorded ? NO_EDITS_RECORDED : 'Read-only / Command session'}
                    </strong>
                    <span className="sys-card-meta">
                      {view.changes.unrecorded ?? `No file edits recorded in ${shortHome(cwd)}.`}
                    </span>
                  </div>
                ) : (
                  <div className="sys-clusters">
                    {clusters.slice(0, 6).map((cluster) => {
                      const clusterModule = cluster.files
                        .map((f) => fileLinkByPath.get(f.path)?.modules[0]?.module)
                        .find((m) => m !== undefined);
                      return (
                        <div key={cluster.name} className="sys-cluster">
                          <div className="sys-cluster-head">
                            <span className="sys-cluster-name mono">
                              {cluster.name}
                              {clusterModule && (
                                <span
                                  className="sys-cluster-pkg"
                                  title={`Module manifest: ${clusterModule.manifest}`}
                                >
                                  {clusterModule.name ?? clusterModule.manifest}
                                </span>
                              )}
                            </span>
                            <span className="sys-cluster-delta num">
                              <FileLines counts={cluster} />
                            </span>
                          </div>
                          {density === 'modules' ? (
                            <div className="sys-cluster-summary">
                              <span className="mono">
                                {cluster.files.length}{' '}
                                {cluster.files.length === 1 ? 'file' : 'files'}
                              </span>
                              {cluster.countedCount > 0 && (
                                <>
                                  <span>·</span>
                                  <span
                                    className={
                                      cluster.verifiedCount === cluster.countedCount
                                        ? 'sys-ver-ok'
                                        : 'sys-ver-warn'
                                    }
                                  >
                                    {cluster.verifiedCount}/{cluster.countedCount} verified
                                  </span>
                                </>
                              )}
                            </div>
                          ) : (
                            <ul className="sys-cluster-files">
                              {cluster.files.slice(0, 5).map((file) => {
                                const fl = fileLinkByPath.get(file.path);
                                const verBadge = fileVerificationBadge(file);
                                const isPinned =
                                  Boolean(effectivePinnedFile) &&
                                  (effectivePinnedFile === file.path ||
                                    file.path.endsWith(`/${effectivePinnedFile}`) ||
                                    effectivePinnedFile?.endsWith(`/${file.path}`));
                                const isBrushed =
                                  isPinned ||
                                  (Boolean(effectiveHoverFile) &&
                                    (effectiveHoverFile === file.path ||
                                      file.path.endsWith(`/${effectiveHoverFile}`) ||
                                      effectiveHoverFile?.endsWith(`/${file.path}`)));
                                const fileStateClass =
                                  verBadge.kind === 'test'
                                    ? 'is-verified'
                                    : verBadge.kind === 'static-check'
                                      ? 'is-static-checked'
                                      : isUnchecked(file)
                                        ? 'is-unverified'
                                        : '';
                                return (
                                  <li key={file.path}>
                                    <button
                                      type="button"
                                      className={`sys-file-btn canvas-footprint-row ${fileStateClass} ${isBrushed ? 'is-brushed' : ''} ${isPinned ? 'is-pinned' : ''}`}
                                      data-pinned={isPinned ? 'true' : undefined}
                                      onMouseEnter={() => handleHoverFile(file.path)}
                                      onMouseLeave={() => handleHoverFile(null)}
                                      onClick={() => {
                                        handlePinFile(file.path);
                                        onRef(file.lastCallId);
                                      }}
                                      title={[file.path, lineDelta(file)]
                                        .filter(Boolean)
                                        .join(', ')}
                                    >
                                      <FileLangMark path={file.path} />
                                      <span className="sys-file-name mono">
                                        <FileNameLabel
                                          name={basename(file.path)}
                                          path={file.path}
                                        />
                                      </span>
                                      <FileSource file={file} />
                                      {fl?.role && (
                                        <span
                                          className="sys-file-role"
                                          title={`Inferred: ${fl.role.rule}`}
                                        >
                                          test
                                        </span>
                                      )}
                                      {verBadge.title ? (
                                        <span
                                          className={`sys-file-status ${verBadge.statusClass}`}
                                          role="img"
                                          title={verBadge.title}
                                          aria-label={verBadge.title}
                                        >
                                          {verBadge.glyph}
                                        </span>
                                      ) : (
                                        <span
                                          className={`sys-file-status ${verBadge.statusClass}`}
                                          aria-hidden="true"
                                        >
                                          {verBadge.glyph}
                                        </span>
                                      )}
                                    </button>
                                  </li>
                                );
                              })}
                              {cluster.files.length > 5 && (
                                <li className="sys-cluster-more">
                                  +{cluster.files.length - 5} more in {cluster.name}
                                </li>
                              )}
                            </ul>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </>
          )}

          {styleConfig.sections.checksAndReview && (
            <>
              {(styleConfig.sections.agentAndTools || showModulesTier) && <FlowConnectorSvg />}

              <div className="sys-tier is-gates">
                <h3 className="sys-tier-title" data-index={checksIdx}>
                  Checks and review
                </h3>
                {styleConfig.sections.coverageMeter && totalFilesCount > 0 && (
                  <div className="sys-cov-card">
                    <div className="sys-cov-head">
                      <span className="sys-stack-label">Coverage</span>
                      <span className="mono num sys-cov-pct">
                        {`${verifiedFilesCount}/${totalFilesCount}${view.changes.atLeast ? ' known' : ''}${verifiedPct === undefined ? '' : ` · ${verifiedPct}%`}`}
                      </span>
                    </div>
                    {verifiedPct !== undefined && (
                      <div className="ver-meter-bar" aria-hidden="true">
                        <span className="ver-meter-fill" style={{ width: `${verifiedPct}%` }} />
                      </div>
                    )}
                    <StillFailing view={view} />
                    <OfAnotherSession files={displayedFiles} />
                  </div>
                )}

                {checks.length === 0 ? (
                  <div className={`sys-card ${unneeded ? 'is-muted' : 'is-warn'}`}>
                    {!unneeded && <span className="sys-badge">Unverified</span>}
                    <strong className="sys-card-title">No checks observed</strong>
                    <span className="sys-card-meta">
                      {totalFilesCount > 0
                        ? `${view.changes.atLeast ? 'At least ' : ''}${totalFilesCount} modified ${totalFilesCount === 1 ? 'file has' : 'files have'} no recorded test or build check.`
                        : (unneeded ?? 'No test, build, or lint runner was observed.')}
                    </span>
                  </div>
                ) : (
                  <div className="sys-stack">
                    {checks.map((v) => (
                      <button
                        key={v.id}
                        type="button"
                        className={`sys-node-btn is-outcome-${v.outcome}`}
                        onClick={() => onRef(v.callId)}
                      >
                        <span className="sys-node-glyph" aria-hidden="true">
                          {outcomeGlyph(v.outcome)}
                        </span>
                        <span className="sys-node-name">{v.method}</span>
                        <span className="sys-node-meta mono">{checkResult(v, v.outcome)}</span>
                      </button>
                    ))}
                  </div>
                )}

                {view.changes.commits.length > 0 && (
                  <div className="sys-stack">
                    <span className="sys-stack-label">Commits ({view.changes.commits.length})</span>
                    {view.changes.commits.slice(0, 4).map((commit) => (
                      <button
                        key={commit.sha}
                        type="button"
                        className="sys-node-btn is-commit"
                        onClick={() => commit.callId && onRef(commit.callId)}
                      >
                        <span className="sys-node-kind">commit</span>
                        <span className="sys-node-name mono">{commit.sha.slice(0, 7)}</span>
                        <span className="sys-node-meta mono">{timeOfDay(commit.at)}</span>
                      </button>
                    ))}
                  </div>
                )}

                {showVerification && openReviews.length > 0 && (
                  <div className="sys-stack">
                    <span className="sys-stack-label">Review ({openReviews.length})</span>
                    {openReviews.slice(0, 3).map((group) => (
                      <button
                        key={group.rule}
                        type="button"
                        className="sys-node-btn is-review"
                        onClick={() => group.items[0]?.refs[0] && onRef(group.items[0].refs[0])}
                      >
                        <span className="sys-node-kind">{group.severity}</span>
                        <span className="sys-node-name">{group.label}</span>
                        <span className="sys-node-meta num">{group.occurrences}x</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      )}

      {showBlastRadius && styleConfig.sections.codeMap && past && view.changes.files.length > 0 && (
        <section className="sys-topology" aria-label="Dependency edges and blast radius">
          <p className="muted">
            The code map covers the whole session, so it is left out at an earlier moment.
          </p>
        </section>
      )}

      {showBlastRadius && styleConfig.sections.codeMap && !past && loadingLinks && !links && (
        <section className="sys-topology is-loading" aria-label="Dependency edges and blast radius">
          <Loading label="Placing changed files in project map" size="sm" />
        </section>
      )}

      {showBlastRadius && styleConfig.sections.codeMap && !past && linksError && !links && (
        <section className="sys-topology is-error" aria-label="Dependency edges and blast radius">
          <p className="muted">
            Salidium could not read the project map for this session just now.
          </p>
          <button type="button" className="btn" onClick={onRetryLinks}>
            Try again
          </button>
        </section>
      )}

      {showBlastRadius &&
        styleConfig.sections.codeMap &&
        links &&
        (links.files.length > 0 || links.repositories.length > 0) && (
          <ProjectMapTopologySection
            links={links}
            files={view.changes.files}
            cwd={cwd}
            styleConfig={styleConfig}
            sectionIndex={codeMapIdx}
            detailLevel={detailLevel}
            delta={delta}
            steeringIntents={steeringIntents}
            externalHoveredPath={effectiveHoverFile}
            externalHoveredPaths={effectiveBrushedPaths}
            pinnedFile={effectivePinnedFile}
            onHoverPath={handleHoverFile}
            onHoverFile={handleHoverFile}
            onHoverPaths={handleHoverPaths}
            onPinFile={handlePinFile}
            onInspectNode={(node) =>
              setInspectionTarget({
                kind: 'node',
                nodeKind: node.nodeKind,
                path: node.path,
                callId: node.callId,
              })
            }
            onRef={onRef}
            onRetry={onRetryLinks}
            onAllowRepository={onAllowRepository}
            allowingRepository={allowingRepository}
            allowError={allowError}
          />
        )}

      <footer className="ex-foot">
        <div className="ex-attribution">
          <p className="ex-mark">Observed directly from this session</p>
        </div>
      </footer>
    </section>
  );
}
