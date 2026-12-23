import type { FileRow, SessionDeltaSummary, SteeringIntent } from '@salidium/core';
import type { ExecutionLinks, FileLink, ModuleLink, Neighbour } from '@salidium/project-map';
import { useMemo, useState } from 'react';
import { basename, dirname, shortHome, shortPath } from '../../lib/format.ts';
import { fileVerificationBadge } from '../../lib/outcome.ts';
import { isNoisePath } from '../../lib/sessionHygiene.ts';
import { buildConnectorPath, type CanvasStyleConfig } from '../../lib/visualPresets.ts';
import { FileLangMark, FileNameLabel } from '../FileLangMark.tsx';
import { RepoAccessCard } from '../RepoAccessCard.tsx';
import {
  COMMIT_CHOSEN_WORDS,
  describeRepositoryStatus,
  EDGE_KIND_WORDS,
  UNLINKED_FILE_WORDS,
} from '../WhereItSits.tsx';
import { DRIFT_BADGE_META } from './InlineEvidencePopover.tsx';

interface OutboundDependencyEdge {
  edge: string;
  fromPath: string;
  fromCallId?: string;
  toPath: string;
  toCallId?: string;
  changed: boolean;
  kind: Neighbour['kind'];
  rule: string;
  line?: number | null;
  role: Neighbour['role'];
  overlay?: Neighbour['overlay'];
}

interface BlastRadiusImporter {
  path: string;
  callId?: string;
  changed: boolean;
  role: Neighbour['role'];
  impactKind?: Neighbour['impactKind'];
  importedSymbols: string[];
  overlay?: Neighbour['overlay'];
  importedTargets: Array<{
    targetPath: string;
    targetCallId?: string;
    kind: Neighbour['kind'];
    rule: string;
    line?: number | null;
    impactKind?: Neighbour['impactKind'];
    importedSymbols?: string[];
    overlay?: Neighbour['overlay'];
  }>;
}

function mergeImpactKind(
  a: Neighbour['impactKind'],
  b: Neighbour['impactKind'],
): Neighbour['impactKind'] {
  if (a === 'symbol-impacted' || b === 'symbol-impacted') return 'symbol-impacted';
  if (a === 'namespace-imported' || b === 'namespace-imported') return 'namespace-imported';
  if (a === 'file-coupled' || b === 'file-coupled') return 'file-coupled';
  return undefined;
}

const NODE_H = 58;

function DepNodePath({ path }: { path: string }) {
  if (path.startsWith('@')) {
    return <span className="dep-node-base">{path}</span>;
  }
  const base = basename(path);
  const rawDir = dirname(path).replace(/^\.$/, '');
  const compactDir = rawDir.replace(/^packages\//, '');
  if (!compactDir || compactDir === path) {
    return (
      <span className="dep-node-base">
        <FileLangMark path={path} />
        <FileNameLabel name={path} path={path} />
      </span>
    );
  }
  return (
    <>
      <span className="dep-node-base">
        <FileLangMark path={path} />
        <FileNameLabel name={base} path={path} />
      </span>
      <span className="dep-node-dir">{compactDir}</span>
    </>
  );
}

export function ProjectMapTopologySection({
  links,
  files,
  cwd,
  styleConfig,
  sectionIndex,
  detailLevel = 'standard',
  delta,
  steeringIntents,
  externalHoveredPath,
  externalHoveredPaths,
  pinnedFile,
  onHoverPath,
  onHoverFile,
  onHoverPaths,
  onPinFile,
  onInspectNode,
  onRef,
  onRetry,
  onAllowRepository,
  allowingRepository,
  allowError,
}: {
  links: ExecutionLinks;
  files: FileRow[];
  cwd: string;
  styleConfig: CanvasStyleConfig;
  sectionIndex: string;
  detailLevel?: 'summary' | 'standard' | 'full';
  delta?: SessionDeltaSummary | null;
  steeringIntents?: ReadonlyArray<SteeringIntent>;
  externalHoveredPath?: string | null;
  externalHoveredPaths?: ReadonlySet<string> | null;
  pinnedFile?: string | null;
  onHoverPath?: (path: string | null) => void;
  onHoverFile?: (path: string | null) => void;
  onHoverPaths?: (paths: ReadonlyArray<string> | null) => void;
  onPinFile?: (path: string | null) => void;
  onInspectNode?: (node: {
    nodeKind: 'modified' | 'upstream' | 'blast';
    path: string;
    callId?: string;
  }) => void;
  onRef: (ref: string) => void;
  onRetry?: () => void;
  onAllowRepository?: (root: string) => void;
  allowingRepository?: string;
  allowError?: string;
}) {
  const [localHoveredNode, setLocalHoveredNode] = useState<string | null>(null);
  const [localPinnedPath, setLocalPinnedPath] = useState<string | null>(null);
  const effectivePinnedPath = pinnedFile !== undefined ? pinnedFile : localPinnedPath;
  const nodeGap = styleConfig.cardGapPx ?? 10;
  const rowPitch = NODE_H + nodeGap;
  const maxNodes = detailLevel === 'full' ? 20 : 8;

  const topology = useMemo(() => {
    const mappedRepos = links.repositories.filter((r) => r.status === 'mapped');
    const unmappedRepos = links.repositories.filter((r) => r.status !== 'mapped');
    const linkedFiles = links.files.filter((f) => f.status === 'linked');

    const callIdByPath = new Map<string, string>();
    for (const row of files) {
      callIdByPath.set(row.path, row.lastCallId);
      callIdByPath.set(shortPath(row.path, cwd).replace(/^\.\//, ''), row.lastCallId);
    }
    for (const lf of linkedFiles) {
      const callId = callIdByPath.get(lf.path);
      if (callId && lf.relativePath) {
        callIdByPath.set(lf.relativePath, callId);
      }
    }

    const outboundEdges: OutboundDependencyEdge[] = [];
    const seenOutbound = new Set<string>();
    const importersByPath = new Map<string, BlastRadiusImporter>();

    for (const file of linkedFiles) {
      const sourcePath = file.relativePath ?? shortPath(file.path, cwd);
      const sourceCallId = callIdByPath.get(file.path) ?? callIdByPath.get(sourcePath);

      for (const n of file.neighbours) {
        if (n.direction === 'imports') {
          if (n.nodeKind === 'file') {
            if (seenOutbound.has(n.edge)) continue;
            seenOutbound.add(n.edge);
            const toPath = n.path ?? n.name ?? n.node;
            outboundEdges.push({
              edge: n.edge,
              fromPath: sourcePath,
              fromCallId: sourceCallId,
              toPath,
              toCallId: callIdByPath.get(toPath),
              changed: n.changed,
              kind: n.kind,
              rule: n.rule,
              line: n.evidence[0]?.line,
              role: n.role,
              overlay: n.overlay,
            });
          }
        } else if (n.direction === 'imported-by' && n.nodeKind === 'file') {
          const importerPath = n.path ?? n.name ?? n.node;
          const existing = importersByPath.get(importerPath);
          const targetEntry = {
            targetPath: sourcePath,
            targetCallId: sourceCallId,
            kind: n.kind,
            rule: n.rule,
            line: n.evidence[0]?.line,
            impactKind: n.impactKind,
            importedSymbols: n.importedSymbols,
            overlay: n.overlay,
          };
          if (existing) {
            existing.impactKind = mergeImpactKind(existing.impactKind, n.impactKind);
            if (n.overlay === 'working-tree') {
              existing.overlay = 'working-tree';
            }
            for (const sym of n.importedSymbols ?? []) {
              if (!existing.importedSymbols.includes(sym)) {
                existing.importedSymbols.push(sym);
              }
            }
            if (!existing.importedTargets.some((t) => t.targetPath === sourcePath)) {
              existing.importedTargets.push(targetEntry);
            }
          } else {
            importersByPath.set(importerPath, {
              path: importerPath,
              callId: callIdByPath.get(importerPath),
              changed: n.changed,
              role: n.role,
              impactKind: n.impactKind,
              importedSymbols: [...(n.importedSymbols ?? [])],
              overlay: n.overlay,
              importedTargets: [targetEntry],
            });
          }
        }
      }
    }

    outboundEdges.sort((a, b) => Number(b.changed) - Number(a.changed));
    const importers = [...importersByPath.values()].sort(
      (a, b) => Number(a.changed) - Number(b.changed),
    );
    const coModifiedEdgesCount = outboundEdges.filter((e) => e.changed).length;
    const dependentModules: Array<{
      sourceModule: ModuleLink['module'];
      dependent: ModuleLink['dependents'][number];
    }> = [];
    for (const mod of links.modules) {
      for (const dep of mod.dependents) {
        dependentModules.push({ sourceModule: mod.module, dependent: dep });
      }
    }

    const linkedByRelPath = new Map<string, FileLink>();
    for (const lf of linkedFiles) {
      const rel = lf.relativePath ?? shortPath(lf.path, cwd).replace(/^\.\//, '');
      linkedByRelPath.set(rel, lf);
      linkedByRelPath.set(lf.path, lf);
    }

    const allEditedCandidates: Array<{
      relPath: string;
      fileRow?: FileRow;
      linkedFile?: FileLink;
    }> = [];
    const seenEditedPaths = new Set<string>();

    const hasNonNoiseFiles = files.some((f) => !isNoisePath(f.path));
    for (const lf of linkedFiles) {
      if (hasNonNoiseFiles && isNoisePath(lf.path)) continue;
      const relPath = lf.relativePath ?? shortPath(lf.path, cwd).replace(/^\.\//, '');
      if (seenEditedPaths.has(relPath)) continue;
      seenEditedPaths.add(relPath);
      const fileRow = files.find(
        (f) => f.path === lf.path || shortPath(f.path, cwd).replace(/^\.\//, '') === relPath,
      );
      allEditedCandidates.push({ relPath, fileRow, linkedFile: lf });
    }
    for (const f of files) {
      if (hasNonNoiseFiles && isNoisePath(f.path)) continue;
      const relPath = shortPath(f.path, cwd).replace(/^\.\//, '');
      if (seenEditedPaths.has(relPath)) continue;
      seenEditedPaths.add(relPath);
      allEditedCandidates.push({
        relPath,
        fileRow: f,
        linkedFile: linkedByRelPath.get(relPath) ?? linkedByRelPath.get(f.path),
      });
    }

    const editedPathSet = new Set(allEditedCandidates.map((c) => c.relPath));

    const modifiedNodes = allEditedCandidates.slice(0, maxNodes).map((item, idx) => {
      const { relPath, fileRow, linkedFile } = item;
      const callId =
        fileRow?.lastCallId ??
        (linkedFile ? callIdByPath.get(linkedFile.path) : undefined) ??
        callIdByPath.get(relPath);
      const mod = linkedFile?.modules[0]?.module;
      const usesEditedPeers = outboundEdges
        .filter((e) => e.fromPath === relPath && (e.changed || editedPathSet.has(e.toPath)))
        .map((e) => e.toPath);
      const usedByEditedPeers = outboundEdges
        .filter((e) => e.toPath === relPath && (e.changed || editedPathSet.has(e.fromPath)))
        .map((e) => e.fromPath);
      const verBadge = fileRow
        ? fileVerificationBadge(fileRow)
        : {
            glyph: '?' as const,
            kind: 'none' as const,
            statusClass: 'is-warn' as const,
            title: undefined,
          };
      return {
        id: `mod:${relPath}`,
        index: idx,
        path: relPath,
        fullPath: fileRow?.path ?? linkedFile?.path ?? relPath,
        callId,
        verified: fileRow?.verifiedAfter ?? false,
        verBadge,
        surfaceChanged: linkedFile?.surfaceChanged,
        overlay: linkedFile?.overlay,
        linesAdded: fileRow?.linesAdded ?? 0,
        linesRemoved: fileRow?.linesRemoved ?? 0,
        modName: mod?.name ?? mod?.manifest,
        usesEditedPeers,
        usedByEditedPeers,
      };
    });
    const modIndexByPath = new Map(modifiedNodes.map((n) => [n.path, n.index]));

    const rawUpstreamNodes: Array<{
      id: string;
      kind: 'file' | 'pkg';
      path: string;
      callId?: string;
      role: OutboundDependencyEdge['role'];
      edgeKind?: Neighbour['kind'];
      edgeRule?: string;
      edgeLine?: number | null;
      overlay?: Neighbour['overlay'];
      fromPaths: string[];
    }> = [];
    const upstreamByKey = new Map<string, (typeof rawUpstreamNodes)[number]>();

    // Enforce strict 1-node-per-file identity: exclude files already in Edited in Session
    for (const edge of outboundEdges) {
      if (edge.changed || editedPathSet.has(edge.toPath)) continue;
      const key = `file:${edge.toPath}`;
      const existing = upstreamByKey.get(key);
      if (existing) {
        if (edge.overlay === 'working-tree') existing.overlay = 'working-tree';
        if (!existing.fromPaths.includes(edge.fromPath)) existing.fromPaths.push(edge.fromPath);
      } else if (rawUpstreamNodes.length < maxNodes) {
        const node = {
          id: key,
          kind: 'file' as const,
          path: edge.toPath,
          callId: edge.toCallId,
          role: edge.role,
          edgeKind: edge.kind,
          edgeRule: edge.rule,
          edgeLine: edge.line,
          overlay: edge.overlay,
          fromPaths: [edge.fromPath],
        };
        rawUpstreamNodes.push(node);
        upstreamByKey.set(key, node);
      }
    }
    for (const file of linkedFiles) {
      const sourcePath = file.relativePath ?? shortPath(file.path, cwd);
      for (const n of file.neighbours) {
        if (n.direction === 'imports' && n.nodeKind !== 'file') {
          const pkgName = n.name ?? n.node;
          const key = `pkg:${pkgName}`;
          const existing = upstreamByKey.get(key);
          if (existing) {
            if (n.overlay === 'working-tree') existing.overlay = 'working-tree';
            if (!existing.fromPaths.includes(sourcePath)) existing.fromPaths.push(sourcePath);
          } else if (rawUpstreamNodes.length < maxNodes) {
            const node = {
              id: key,
              kind: 'pkg' as const,
              path: pkgName,
              role: null,
              edgeKind: n.kind,
              edgeRule: n.rule,
              edgeLine: n.evidence[0]?.line,
              overlay: n.overlay,
              fromPaths: [sourcePath],
            };
            rawUpstreamNodes.push(node);
            upstreamByKey.set(key, node);
          }
        }
      }
    }

    const barycenter = (paths: string[]) => {
      const idxs = paths
        .map((p) => modIndexByPath.get(p))
        .filter((i): i is number => i !== undefined);
      if (idxs.length === 0) return 999;
      return idxs.reduce((a, b) => a + b, 0) / idxs.length;
    };

    const upstreamNodes = rawUpstreamNodes
      .sort((a, b) => barycenter(a.fromPaths) - barycenter(b.fromPaths))
      .map((node, index) => ({ ...node, index }));

    const rawBlastNodes: Array<{
      id: string;
      kind: 'ring1' | 'ring2';
      path: string;
      sub?: string;
      callId?: string;
      targetCallId?: string;
      role: BlastRadiusImporter['role'];
      edgeKind?: Neighbour['kind'];
      edgeRule?: string;
      edgeLine?: number | null;
      impactKind?: Neighbour['impactKind'];
      importedSymbols: string[];
      overlay?: Neighbour['overlay'];
      targetPaths: string[];
    }> = [];

    // Enforce strict 1-node-per-file identity: only unedited downstream files & tests
    for (const imp of importers) {
      if (imp.changed || editedPathSet.has(imp.path)) continue;
      if (rawBlastNodes.length >= maxNodes) break;
      const first = imp.importedTargets[0];
      rawBlastNodes.push({
        id: `imp:${imp.path}`,
        kind: 'ring1',
        path: imp.path,
        callId: imp.callId,
        targetCallId: first?.targetCallId,
        role: imp.role,
        edgeKind: first?.kind,
        edgeRule: first?.rule,
        edgeLine: first?.line,
        impactKind: imp.impactKind,
        importedSymbols: imp.importedSymbols,
        overlay: imp.overlay,
        targetPaths: imp.importedTargets.map((t) => t.targetPath),
      });
    }
    for (const { sourceModule, dependent } of dependentModules.slice(
      0,
      Math.max(0, maxNodes - rawBlastNodes.length),
    )) {
      const matchedModPaths = modifiedNodes
        .filter((m) => m.modName === (sourceModule.name ?? sourceModule.manifest))
        .map((m) => m.path)
        .slice(0, 1);
      rawBlastNodes.push({
        id: `ring2:${dependent.edge}`,
        kind: 'ring2',
        path: dependent.module.name ?? dependent.module.manifest,
        sub: dependent.module.manifest,
        role: null,
        importedSymbols: [],
        targetPaths:
          matchedModPaths.length > 0
            ? matchedModPaths
            : modifiedNodes.slice(0, 1).map((m) => m.path),
      });
    }

    const blastNodes = rawBlastNodes
      .sort((a, b) => barycenter(a.targetPaths) - barycenter(b.targetPaths))
      .map((node, index) => ({ ...node, index }));

    const leftSvgEdges: Array<{
      key: string;
      upId: string;
      modId: string;
      yUp: number;
      yMod: number;
    }> = [];
    for (const up of upstreamNodes) {
      for (const fromPath of up.fromPaths) {
        const mIdx = modIndexByPath.get(fromPath);
        if (mIdx === undefined) continue;
        const yUp = up.index * rowPitch + NODE_H / 2;
        const yMod = mIdx * rowPitch + NODE_H / 2;
        leftSvgEdges.push({
          key: `${up.id}->${fromPath}`,
          upId: up.id,
          modId: `mod:${fromPath}`,
          yUp,
          yMod,
        });
      }
    }

    const rightSvgEdges: Array<{
      key: string;
      blastId: string;
      modId: string;
      modPath: string;
      blastPath: string;
      yBlast: number;
      yMod: number;
      isTest: boolean;
    }> = [];
    for (const bn of blastNodes) {
      for (const targetPath of bn.targetPaths) {
        const mIdx = modIndexByPath.get(targetPath);
        if (mIdx === undefined) continue;
        const yBlast = bn.index * rowPitch + NODE_H / 2;
        const yMod = mIdx * rowPitch + NODE_H / 2;
        rightSvgEdges.push({
          key: `${targetPath}->${bn.id}`,
          blastId: bn.id,
          modId: `mod:${targetPath}`,
          modPath: targetPath,
          blastPath: bn.path,
          yBlast,
          yMod,
          isTest: Boolean(bn.role),
        });
      }
    }

    return {
      mappedRepos,
      unmappedRepos,
      modifiedNodes,
      upstreamNodes,
      blastNodes,
      leftSvgEdges,
      rightSvgEdges,
      coModifiedEdgesCount,
    };
  }, [links, files, cwd, rowPitch, maxNodes]);

  const {
    mappedRepos,
    unmappedRepos,
    modifiedNodes,
    upstreamNodes,
    blastNodes,
    leftSvgEdges,
    rightSvgEdges,
    coModifiedEdgesCount,
  } = topology;

  const resolvedExternalNodeIds = useMemo(() => {
    const matched = new Set<string>();
    const queryPaths: string[] = [];
    if (effectivePinnedPath) {
      queryPaths.push(effectivePinnedPath);
    }
    if (externalHoveredPaths && externalHoveredPaths.size > 0) {
      for (const p of externalHoveredPaths) {
        if (!queryPaths.includes(p)) queryPaths.push(p);
      }
    }
    if (externalHoveredPath && !queryPaths.includes(externalHoveredPath)) {
      queryPaths.push(externalHoveredPath);
    }
    if (queryPaths.length === 0) return matched;

    const matchCandidate = (candidate: string, target: string) =>
      candidate === target ||
      target.endsWith(`/${candidate}`) ||
      candidate.endsWith(`/${target}`) ||
      basename(candidate) === basename(target);

    for (const target of queryPaths) {
      for (const m of modifiedNodes) {
        if (matchCandidate(m.path, target)) matched.add(m.id);
      }
      for (const b of blastNodes) {
        if (matchCandidate(b.path, target)) matched.add(b.id);
      }
      for (const u of upstreamNodes) {
        if (matchCandidate(u.path, target)) matched.add(u.id);
      }
    }
    return matched;
  }, [
    effectivePinnedPath,
    externalHoveredPath,
    externalHoveredPaths,
    modifiedNodes,
    blastNodes,
    upstreamNodes,
  ]);

  const activeHoveredNodeIds = useMemo(() => {
    if (localHoveredNode) return new Set([localHoveredNode]);
    return resolvedExternalNodeIds;
  }, [localHoveredNode, resolvedExternalNodeIds]);

  const hasActiveHover = activeHoveredNodeIds.size > 0;

  const isNodePinned = (path: string) =>
    Boolean(effectivePinnedPath) &&
    (effectivePinnedPath === path ||
      path.endsWith(`/${effectivePinnedPath}`) ||
      effectivePinnedPath?.endsWith(`/${path}`) ||
      basename(path) === basename(effectivePinnedPath ?? ''));

  const handleNodePin = (path: string) => {
    if (onPinFile) {
      onPinFile(path);
    } else {
      setLocalPinnedPath((prev) => (prev === path ? null : path));
    }
  };

  const handleNodeEnter = (id: string, path: string) => {
    setLocalHoveredNode(id);
    onHoverPath?.(path);
    onHoverFile?.(path);
    onHoverPaths?.([path]);
  };
  const handleNodeLeave = () => {
    setLocalHoveredNode(null);
    onHoverPath?.(null);
    onHoverFile?.(null);
    onHoverPaths?.(null);
  };

  const connectedToHovered = useMemo(() => {
    const connected = new Set<string>();
    if (activeHoveredNodeIds.size === 0) return connected;
    for (const hid of activeHoveredNodeIds) {
      connected.add(hid);
    }
    for (const e of leftSvgEdges) {
      if (activeHoveredNodeIds.has(e.upId) || activeHoveredNodeIds.has(e.modId)) {
        connected.add(e.upId);
        connected.add(e.modId);
      }
    }
    for (const e of rightSvgEdges) {
      if (activeHoveredNodeIds.has(e.blastId) || activeHoveredNodeIds.has(e.modId)) {
        connected.add(e.blastId);
        connected.add(e.modId);
      }
    }
    for (const m of modifiedNodes) {
      if (activeHoveredNodeIds.has(m.id)) {
        for (const peer of [...m.usesEditedPeers, ...m.usedByEditedPeers]) {
          connected.add(`mod:${peer}`);
        }
      }
    }
    return connected;
  }, [activeHoveredNodeIds, leftSvgEdges, rightSvgEdges, modifiedNodes]);

  const nodeTraceClass = (id: string) =>
    !hasActiveHover ? '' : connectedToHovered.has(id) ? 'is-traced' : 'is-dimmed';

  const matchIntentForPath = (candidatePath: string, fullPath?: string) => {
    if (!steeringIntents || steeringIntents.length === 0) return undefined;
    return steeringIntents.find(
      (i) =>
        i.targetPath === candidatePath ||
        (fullPath && i.targetPath === fullPath) ||
        candidatePath.endsWith(`/${i.targetPath}`) ||
        i.targetPath.endsWith(`/${candidatePath}`) ||
        fullPath?.endsWith(`/${i.targetPath}`) ||
        basename(i.targetPath) === basename(candidatePath),
    );
  };

  const maxRows = Math.max(1, upstreamNodes.length, modifiedNodes.length, blastNodes.length);
  const svgHeight = maxRows * rowPitch - nodeGap;
  const hasUpstream = upstreamNodes.length > 0;
  const hasDownstream = blastNodes.length > 0;
  const upstreamFileCount = upstreamNodes.filter((n) => n.kind === 'file').length;
  const upstreamPkgCount = upstreamNodes.filter((n) => n.kind === 'pkg').length;
  const upstreamTitle =
    upstreamFileCount > 0 && upstreamPkgCount === 0
      ? `Imported Files (${upstreamNodes.length})`
      : upstreamPkgCount > 0 && upstreamFileCount === 0
        ? `Imported Packages (${upstreamNodes.length})`
        : `Imports (${upstreamNodes.length})`;
  const upstreamMeta =
    upstreamFileCount > 0 && upstreamPkgCount > 0
      ? `${upstreamFileCount} ${upstreamFileCount === 1 ? 'file' : 'files'} · ${upstreamPkgCount} ${upstreamPkgCount === 1 ? 'pkg' : 'pkgs'}`
      : 'Used by edits';

  const testBlastCount = blastNodes.filter((n) => Boolean(n.role)).length;
  const callerBlastCount = blastNodes.length - testBlastCount;
  const downstreamTitle =
    testBlastCount > 0 && callerBlastCount === 0
      ? `Related Tests (${blastNodes.length})`
      : callerBlastCount > 0 && testBlastCount === 0
        ? `Dependents (${blastNodes.length})`
        : `Dependents & Tests (${blastNodes.length})`;

  const gridShapeClass =
    hasUpstream && hasDownstream
      ? ''
      : hasUpstream && !hasDownstream
        ? 'is-two-col-left'
        : !hasUpstream && hasDownstream
          ? 'is-two-col-right'
          : 'is-one-col';

  return (
    <section className="sys-topology" aria-label="Code map and impact">
      <div className="sys-topology-head">
        <h3 className="sys-tier-title" data-index={sectionIndex}>
          Code Map &amp; Impact
        </h3>
        {mappedRepos.length > 0 && (
          <div className="sys-repo-anchors">
            {mappedRepos.map((repo) => (
              <span key={repo.root} className="sys-repo-anchor">
                <bdi className="mono" title={repo.root}>
                  {shortHome(repo.root)}
                </bdi>
                {repo.commit && (
                  <>
                    {' · '}
                    <span className="mono" title={repo.commit.id}>
                      {repo.commit.id.slice(0, 7)}
                    </span>
                    {' · '}
                    <span className="where-quiet">{COMMIT_CHOSEN_WORDS[repo.commit.chosen]}</span>
                    {' · '}
                    <span
                      className="rp-derived"
                      title="Salidium read this commit while the session ran"
                    >
                      Observed
                    </span>
                  </>
                )}
              </span>
            ))}
          </div>
        )}
      </div>

      {mappedRepos.some((r) => r.mapComplete === false) && (
        <p className="rp-caveat">
          The map stopped at a size bound, so a missing link here means unknown, not none.
        </p>
      )}

      {mappedRepos.length > 0 && (
        <div
          className={`sys-topology-grid dep-graph-board canvas-topology-columns ${gridShapeClass}`}
        >
          {hasUpstream && (
            <>
              {/* Column 1: Dynamically Derived Upstream Imports */}
              <div className="sys-topology-col is-edges">
                <div className="sys-topology-col-head">
                  <h4 className="sys-stack-label">{upstreamTitle}</h4>
                  <span className="where-quiet mono">{upstreamMeta}</span>
                </div>

                <ul className="dep-node-list">
                  {upstreamNodes.map((node) => (
                    // biome-ignore lint/a11y/useKeyWithClickEvents: inner button handles keyboard activation; li handles card-area tap-to-pin on coarse pointers
                    <li
                      key={node.id}
                      className={`dep-node-card canvas-topology-node ${isNodePinned(node.path) ? 'is-pinned' : ''} ${nodeTraceClass(node.id)}`}
                      data-pinned={isNodePinned(node.path) ? 'true' : undefined}
                      onMouseEnter={() => handleNodeEnter(node.id, node.path)}
                      onMouseLeave={handleNodeLeave}
                      onClick={() => handleNodePin(node.path)}
                    >
                      <div className="dep-node-top">
                        {node.callId || onInspectNode ? (
                          <button
                            type="button"
                            className="sys-edge-node is-btn mono"
                            onClick={(e) => {
                              if ((e.metaKey || e.ctrlKey) && node.callId) {
                                onRef(node.callId);
                              } else if (onInspectNode) {
                                onInspectNode({
                                  nodeKind: 'upstream',
                                  path: node.path,
                                  callId: node.callId,
                                });
                              } else if (node.callId) {
                                onRef(node.callId);
                              }
                            }}
                            title={node.path}
                          >
                            <DepNodePath path={node.path} />
                          </button>
                        ) : (
                          <span className="sys-edge-node mono" title={node.path}>
                            <DepNodePath path={node.path} />
                          </span>
                        )}
                      </div>
                      <div className="sys-edge-badges">
                        {node.overlay === 'working-tree' && (
                          <span
                            className="sys-pill is-live-overlay"
                            title="Observed via live uncommitted working-tree overlay"
                          >
                            Live Uncommitted
                          </span>
                        )}
                        {node.kind === 'pkg' ? (
                          <span className="where-quiet">Package</span>
                        ) : (
                          <span className="where-quiet">File</span>
                        )}
                        {node.edgeKind && EDGE_KIND_WORDS[node.edgeKind] && (
                          <span className="where-quiet">{EDGE_KIND_WORDS[node.edgeKind]}</span>
                        )}
                        {detailLevel === 'full' && node.edgeRule && (
                          <span className="where-quiet mono">
                            {node.edgeRule}
                            {node.edgeLine ? ` · L${node.edgeLine}` : ''}
                          </span>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              </div>

              {/* SVG Gutter 1: Clean Left-to-Right Curves (Imports -> Edited Files) */}
              <div className="dep-svg-col" aria-hidden="true">
                <div className="dep-svg-col-spacer" />
                <svg
                  className="dep-svg-gutter"
                  viewBox={`0 0 88 ${svgHeight}`}
                  style={{ height: svgHeight }}
                  fill="none"
                  aria-hidden="true"
                >
                  {leftSvgEdges.map((edge) => {
                    const traced =
                      hasActiveHover &&
                      (activeHoveredNodeIds.has(edge.upId) || activeHoveredNodeIds.has(edge.modId));
                    const dimmed = hasActiveHover && !traced;
                    const strokeColor = traced
                      ? 'var(--custom-accent-color, var(--accent))'
                      : 'var(--custom-connector-color, var(--border-strong))';
                    const sw = traced
                      ? String(styleConfig.connectorWidthPx + 0.65)
                      : String(styleConfig.connectorWidthPx);
                    return (
                      <g
                        key={`curve-${edge.key}`}
                        className={`dep-svg-edge ${traced ? 'is-traced' : ''} ${dimmed ? 'is-dimmed' : ''}`}
                      >
                        <circle cx="5" cy={edge.yUp} r="2.4" fill={strokeColor} />
                        <path
                          d={buildConnectorPath(
                            styleConfig.connectorStyle,
                            5,
                            edge.yUp,
                            82,
                            edge.yMod,
                          )}
                          stroke={strokeColor}
                          strokeWidth={sw}
                        />
                        <path
                          d={`M 77 ${edge.yMod - 3.5} L 83 ${edge.yMod} L 77 ${edge.yMod + 3.5}`}
                          stroke={strokeColor}
                          strokeWidth={sw}
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      </g>
                    );
                  })}
                </svg>
              </div>
            </>
          )}

          {/* Column 2: Edited Files (Single Canonical Identity for All Touched Files) */}
          <div className="sys-topology-col is-modified">
            <div className="sys-topology-col-head">
              <h4 className="sys-stack-label">
                {modifiedNodes.length === 1 ? 'Edited File' : 'Edited Files'} (
                {modifiedNodes.length})
              </h4>
              {coModifiedEdgesCount > 0 && (
                <span className="sys-pill is-accent">{coModifiedEdgesCount} Linked Edit</span>
              )}
            </div>
            <ul className="dep-node-list">
              {modifiedNodes.map((node) => {
                const drift = delta?.driftByPath[node.fullPath] ?? delta?.driftByPath[node.path];
                const driftMeta =
                  drift && drift !== 'unchanged' ? DRIFT_BADGE_META[drift] : undefined;
                const isDeltaUnchanged = Boolean(delta && drift === 'unchanged');
                const matchedIntent = matchIntentForPath(node.path, node.fullPath);

                return (
                  // biome-ignore lint/a11y/useKeyWithClickEvents: inner button handles keyboard activation; li handles card-area tap-to-pin on coarse pointers
                  <li
                    key={node.id}
                    className={`dep-node-card canvas-topology-node is-active-mod ${isNodePinned(node.path) ? 'is-pinned' : ''} ${matchedIntent ? 'is-planned-steer' : ''} ${isDeltaUnchanged ? 'is-delta-unchanged' : ''} ${nodeTraceClass(node.id)}`}
                    data-pinned={isNodePinned(node.path) ? 'true' : undefined}
                    onMouseEnter={() => handleNodeEnter(node.id, node.path)}
                    onMouseLeave={handleNodeLeave}
                    onClick={() => handleNodePin(node.path)}
                  >
                    <div className="dep-node-top">
                      {node.callId || onInspectNode ? (
                        <button
                          type="button"
                          className="sys-edge-node is-btn mono"
                          onClick={(e) => {
                            if ((e.metaKey || e.ctrlKey) && node.callId) {
                              onRef(node.callId);
                            } else if (onInspectNode) {
                              onInspectNode({
                                nodeKind: 'modified',
                                path: node.path,
                                callId: node.callId,
                              });
                            } else if (node.callId) {
                              onRef(node.callId);
                            }
                          }}
                          title={node.path}
                        >
                          <span className="dep-node-base">
                            <FileLangMark path={node.path} />
                            <FileNameLabel name={basename(node.path)} path={node.path} />
                          </span>
                        </button>
                      ) : (
                        <span className="sys-edge-node mono" title={node.path}>
                          <span className="dep-node-base">
                            <FileLangMark path={node.path} />
                            <FileNameLabel name={basename(node.path)} path={node.path} />
                          </span>
                        </span>
                      )}
                      <span className="sys-cluster-delta num">
                        {matchedIntent && (
                          <>
                            <span
                              className="ev-word-drift"
                              data-tone={
                                matchedIntent.action === 'verify-first' ? 'warn' : 'accent'
                              }
                              title={`Counterfactual (${matchedIntent.epistemic}): ${matchedIntent.action}${matchedIntent.viaPath ? ` via ${matchedIntent.viaPath}` : ''}`}
                            >
                              {matchedIntent.action === 'revert-edit'
                                ? 'Revert'
                                : matchedIntent.action === 'reroute-via'
                                  ? `Reroute → ${basename(matchedIntent.viaPath || 'adapter')}`
                                  : matchedIntent.action === 'verify-first'
                                    ? 'Verify first'
                                    : 'Steer'}
                            </span>{' '}
                          </>
                        )}
                        {driftMeta && (
                          <>
                            <span
                              className="ev-word-drift"
                              data-tone={driftMeta.tone}
                              title={driftMeta.label}
                            >
                              {driftMeta.short}
                            </span>{' '}
                          </>
                        )}
                        {(node.linesAdded > 0 || node.linesRemoved > 0) && (
                          <>
                            <span className="add">+{node.linesAdded}</span>{' '}
                            <span className="del">-{node.linesRemoved}</span>{' '}
                          </>
                        )}
                        {node.verBadge.title ? (
                          <span
                            className={`dep-node-status ${node.verBadge.statusClass}`}
                            role="img"
                            title={node.verBadge.title}
                            aria-label={node.verBadge.title}
                          >
                            {node.verBadge.glyph}
                          </span>
                        ) : (
                          <span
                            className={`dep-node-status ${node.verBadge.statusClass}`}
                            aria-hidden="true"
                          >
                            {node.verBadge.glyph}
                          </span>
                        )}
                      </span>
                    </div>
                    <div className="sys-edge-badges">
                      <span className="where-quiet mono">
                        {node.modName ?? dirname(node.path).replace(/^packages\//, '')}
                      </span>
                      {node.overlay === 'working-tree' && (
                        <span
                          className="sys-pill is-live-overlay"
                          title="Observed via live uncommitted working-tree overlay"
                        >
                          Live Uncommitted
                        </span>
                      )}
                      {node.surfaceChanged === 'internal-only' && (
                        <span
                          className="where-quiet"
                          title="Diff hunks stayed internal without changing exported symbol surface"
                        >
                          Internal Edit
                        </span>
                      )}
                      {node.surfaceChanged === 'exports-touched' && (
                        <span
                          className="sys-pill is-accent"
                          title="Diff hunks modified exported symbols"
                        >
                          Exports Touched
                        </span>
                      )}
                      {matchedIntent?.note && (
                        <span className="rp-derived" title={matchedIntent.note}>
                          Steer: {matchedIntent.note}
                        </span>
                      )}
                      {node.usesEditedPeers.map((peer) => (
                        <span
                          key={`uses-${peer}`}
                          className="where-changed"
                          title={`Imports ${peer}`}
                        >
                          ↳ {basename(peer)}
                        </span>
                      ))}
                      {node.usedByEditedPeers.map((peer) => (
                        <span
                          key={`usedby-${peer}`}
                          className="where-changed"
                          title={`Imported by ${peer}`}
                        >
                          ↑ {basename(peer)}
                        </span>
                      ))}
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>

          {hasDownstream && (
            <>
              {/* SVG Gutter 2: Clean Left-to-Right Curves (Edited Files -> Dependents & Tests) */}
              <div className="dep-svg-col" aria-hidden="true">
                <div className="dep-svg-col-spacer" />
                <svg
                  className="dep-svg-gutter"
                  viewBox={`0 0 88 ${svgHeight}`}
                  style={{ height: svgHeight }}
                  fill="none"
                  aria-hidden="true"
                >
                  {rightSvgEdges.map((edge) => {
                    const traced =
                      hasActiveHover &&
                      (activeHoveredNodeIds.has(edge.blastId) ||
                        activeHoveredNodeIds.has(edge.modId));
                    const dimmed = hasActiveHover && !traced;
                    const modIntent = matchIntentForPath(edge.modPath);
                    const blastIntent = matchIntentForPath(edge.blastPath);
                    const isSevered =
                      !edge.isTest &&
                      (modIntent?.action === 'revert-edit' ||
                        modIntent?.action === 'reroute-via' ||
                        blastIntent?.action === 'decouple-caller');
                    const isRerouted = !edge.isTest && modIntent?.action === 'reroute-via';
                    const midY = (edge.yMod + edge.yBlast) / 2;
                    const strokeColor = traced
                      ? 'var(--custom-accent-color, var(--accent))'
                      : isRerouted
                        ? 'var(--accent)'
                        : isSevered
                          ? 'var(--ok)'
                          : edge.isTest
                            ? 'var(--custom-connector-color, var(--border-strong))'
                            : 'var(--warn)';
                    const sw = traced
                      ? String(styleConfig.connectorWidthPx + 0.65)
                      : String(styleConfig.connectorWidthPx);
                    const viaLabel = isRerouted
                      ? basename(modIntent?.viaPath || 'adapter').slice(0, 12)
                      : '';
                    return (
                      <g
                        key={`curve-${edge.key}`}
                        className={`dep-svg-edge ${isSevered ? 'is-counterfactual-severed' : ''} ${isRerouted ? 'is-counterfactual-reroute' : ''} ${traced ? 'is-traced' : ''} ${dimmed ? 'is-dimmed' : ''}`}
                      >
                        <circle cx="5" cy={edge.yMod} r="2.4" fill={strokeColor} />
                        <path
                          d={buildConnectorPath(
                            styleConfig.connectorStyle,
                            5,
                            edge.yMod,
                            82,
                            edge.yBlast,
                          )}
                          stroke={strokeColor}
                          strokeWidth={sw}
                          strokeDasharray={isSevered ? '3.5 3.5' : undefined}
                        />
                        {isRerouted && (
                          <>
                            <path
                              d={`M 5 ${edge.yMod} Q 44 ${Math.max(8, Math.min(edge.yMod, edge.yBlast) - 18)}, 82 ${edge.yBlast}`}
                              stroke="var(--accent)"
                              strokeWidth={sw}
                              strokeDasharray="4 2"
                              fill="none"
                            />
                            <rect
                              x="10"
                              y={midY - 8}
                              width="68"
                              height="15"
                              rx="4"
                              fill="var(--bg)"
                              stroke="var(--accent)"
                              strokeWidth="1"
                              strokeDasharray="2.5 1.5"
                            />
                            <text
                              x="44"
                              y={midY + 2.5}
                              textAnchor="middle"
                              fill="var(--accent)"
                              fontSize="8.5"
                              fontFamily="var(--font-mono)"
                            >
                              via {viaLabel}
                            </text>
                          </>
                        )}
                        {isSevered && !isRerouted && (
                          <>
                            <circle
                              cx="44"
                              cy={midY}
                              r="6.5"
                              fill="var(--bg)"
                              stroke="var(--ok)"
                              strokeWidth="1.2"
                            />
                            <path
                              d={`M 41.5 ${midY - 2.5} L 46.5 ${midY + 2.5} M 46.5 ${midY - 2.5} L 41.5 ${midY + 2.5}`}
                              stroke="var(--ok)"
                              strokeWidth="1.35"
                              strokeLinecap="round"
                            />
                          </>
                        )}
                        <path
                          d={`M 77 ${edge.yBlast - 3.5} L 83 ${edge.yBlast} L 77 ${edge.yBlast + 3.5}`}
                          stroke={strokeColor}
                          strokeWidth={sw}
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      </g>
                    );
                  })}
                </svg>
              </div>

              {/* Column 3: Dynamically Derived Downstream Dependents & Tests */}
              <div className="sys-topology-col is-blast">
                <div className="sys-topology-col-head">
                  <h4 className="sys-stack-label">{downstreamTitle}</h4>
                  {callerBlastCount > 0 && (
                    <span className="sys-pill is-warn">
                      {callerBlastCount} Unedited {callerBlastCount === 1 ? 'Caller' : 'Callers'}
                    </span>
                  )}
                </div>

                <ul className="dep-node-list">
                  {blastNodes.map((node) => {
                    const fallbackCallId = node.callId ?? node.targetCallId;
                    const matchedCallerIntent = matchIntentForPath(node.path);
                    const isProtectedBySteer =
                      !node.role &&
                      (matchedCallerIntent?.action === 'decouple-caller' ||
                        (node.targetPaths.length > 0 &&
                          node.targetPaths.every((tp) => {
                            const mi = matchIntentForPath(tp);
                            return mi?.action === 'revert-edit' || mi?.action === 'reroute-via';
                          })));
                    const isFileCoupledOnly = !node.role && node.impactKind === 'file-coupled';
                    const neighborCardClass = node.role
                      ? ''
                      : isProtectedBySteer
                        ? 'is-steer-protected'
                        : isFileCoupledOnly
                          ? 'is-file-coupled'
                          : 'is-untouched-neighbor';
                    return (
                      // biome-ignore lint/a11y/useKeyWithClickEvents: inner button handles keyboard activation; li handles card-area tap-to-pin on coarse pointers
                      <li
                        key={node.id}
                        className={`dep-node-card canvas-topology-node ${isNodePinned(node.path) ? 'is-pinned' : ''} ${neighborCardClass} ${matchedCallerIntent || isProtectedBySteer ? 'is-planned-steer' : ''} ${nodeTraceClass(node.id)}`}
                        data-pinned={isNodePinned(node.path) ? 'true' : undefined}
                        onMouseEnter={() => handleNodeEnter(node.id, node.path)}
                        onMouseLeave={handleNodeLeave}
                        onClick={() => handleNodePin(node.path)}
                      >
                        <div className="dep-node-top">
                          {fallbackCallId || onInspectNode ? (
                            <button
                              type="button"
                              className="sys-edge-node is-btn mono"
                              onClick={(e) => {
                                if ((e.metaKey || e.ctrlKey) && fallbackCallId) {
                                  onRef(fallbackCallId);
                                } else if (onInspectNode) {
                                  onInspectNode({
                                    nodeKind: 'blast',
                                    path: node.path,
                                    callId: fallbackCallId,
                                  });
                                } else if (fallbackCallId) {
                                  onRef(fallbackCallId);
                                }
                              }}
                              title={node.path}
                            >
                              <DepNodePath path={node.path} />
                            </button>
                          ) : (
                            <span className="sys-edge-node mono" title={node.path}>
                              <DepNodePath path={node.path} />
                            </span>
                          )}
                          {isProtectedBySteer ? (
                            <span
                              className="ev-word-drift"
                              data-tone="good"
                              title="Counterfactual simulation: protected from direct blast-radius impact"
                            >
                              PROTECTED
                            </span>
                          ) : (
                            node.sub && (
                              <span className="dep-node-dir mono" title={node.sub}>
                                {node.sub.replace(/^packages\//, '')}
                              </span>
                            )
                          )}
                        </div>
                        <div className="sys-edge-badges">
                          {node.overlay === 'working-tree' && (
                            <span
                              className="sys-pill is-live-overlay"
                              title="Observed via live uncommitted working-tree overlay"
                            >
                              Live Uncommitted
                            </span>
                          )}
                          {node.kind === 'ring2' ? (
                            <span className="where-quiet">Dependent Package</span>
                          ) : node.role ? (
                            <span className="rp-derived" title={`Inferred: ${node.role.rule}`}>
                              Test Suite
                            </span>
                          ) : isProtectedBySteer ? (
                            <span className="rp-derived">Decoupled (planned)</span>
                          ) : node.impactKind === 'symbol-impacted' ? (
                            <>
                              <span className="sys-neighbor-untouched is-symbol-impact">
                                Symbol Impact
                              </span>
                              {node.importedSymbols.length > 0 && (
                                <span
                                  className="where-quiet mono"
                                  title={`Imports ${node.importedSymbols.join(', ')}`}
                                >
                                  imports {node.importedSymbols.slice(0, 2).join(', ')}
                                  {node.importedSymbols.length > 2
                                    ? ` +${node.importedSymbols.length - 2}`
                                    : ''}
                                </span>
                              )}
                            </>
                          ) : node.impactKind === 'namespace-imported' ? (
                            <span className="sys-neighbor-untouched">Namespace Import</span>
                          ) : node.impactKind === 'file-coupled' ? (
                            <span
                              className="where-quiet"
                              title="Caller imports untouched symbols from the edited file"
                            >
                              Other Symbol
                            </span>
                          ) : (
                            <span className="sys-neighbor-untouched">Unedited Caller</span>
                          )}
                          {node.edgeKind && EDGE_KIND_WORDS[node.edgeKind] && (
                            <span className="where-quiet">{EDGE_KIND_WORDS[node.edgeKind]}</span>
                          )}
                          {detailLevel === 'full' && node.edgeRule && (
                            <span className="where-quiet mono">
                              {node.edgeRule}
                              {node.edgeLine ? ` · L${node.edgeLine}` : ''}
                            </span>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </div>
            </>
          )}
        </div>
      )}

      {unmappedRepos.map((repository) => {
        const repoFiles = links.files.filter(
          (f) =>
            f.status === 'repository-not-mapped' &&
            f.repository === repository.root &&
            !isNoisePath(f.path),
        );
        const allowing = allowingRepository === repository.root;
        const repoAllowError = allowingRepository === repository.root ? allowError : undefined;
        return (
          <section
            key={repository.root}
            className={`sys-unmapped-card is-${repository.status}`}
            aria-label={`Repository ${repository.root}`}
          >
            {repository.status === 'not-opted-in' ? (
              <RepoAccessCard
                root={repository.root}
                onAllowRepository={onAllowRepository}
                allowing={allowing}
                allowError={repoAllowError}
                buttonLabel="Allow repository"
              />
            ) : (
              <>
                <p className="where-at">
                  <bdi className="mono" title={repository.root}>
                    {shortHome(repository.root)}
                  </bdi>
                </p>
                <p className="where-why">{describeRepositoryStatus(repository)}</p>
                {repository.status === 'map-unavailable' &&
                  repository.unavailable === 'busy' &&
                  onRetry && (
                    <button type="button" className="btn" onClick={onRetry}>
                      Try again
                    </button>
                  )}
              </>
            )}
            {repoFiles.length > 0 && (
              <ul className="where-plain">
                {repoFiles.map((f) => (
                  <li key={f.path} className="mono" title={f.path}>
                    <bdi>{f.relativePath ?? f.path}</bdi>
                  </li>
                ))}
              </ul>
            )}
          </section>
        );
      })}

      {(['not-in-map', 'outside-repository', 'repository-unknown'] as const).map((status) => {
        const unlinked = links.files.filter((f) => f.status === status && !isNoisePath(f.path));
        if (unlinked.length === 0) return null;
        return (
          <div key={status} className="sys-unlinked-card">
            <p className="where-why">{UNLINKED_FILE_WORDS[status]}</p>
            <ul className="where-plain">
              {unlinked.map((f) => (
                <li key={f.path} className="mono" title={f.path}>
                  <bdi>{f.relativePath ?? shortHome(f.path)}</bdi>
                </li>
              ))}
            </ul>
          </div>
        );
      })}
    </section>
  );
}
