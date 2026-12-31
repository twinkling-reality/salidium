import { existsSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { composeCanvasSpec, isUnchecked, projectSession } from '@salidium/core';
import {
  DaemonProjectMapService,
  daemonPaths,
  readHeadCommit,
  SqliteStore,
  storeDamage,
} from '@salidium/daemon';
import {
  FILE_EDGE_KINDS,
  type FileNode,
  fileNodeId,
  type MapEdge,
  type MapNode,
  type ModuleNode,
  type ProjectMap,
} from '@salidium/project-map';
import type { SessionStatus } from '@salidium/protocol';
import { scrubText } from '@salidium/views';
import {
  evaluateSessionDrift,
  evaluateSessionDriftFromState,
  findSessionId,
  isAtWork,
  loadCachedProjectMapSync,
  loadRepoPeerSessionsSync,
  loadRunState,
  mapOfFolderSync,
  normalizeComparePath,
  pathsMatchOrContain,
  readHeadCommitSync,
  relativeToRoot,
  resolveGitRootsSync,
  resolveLocalSessionUnderstanding,
  SeveralSessionsError,
  safeListOptedInRepositories,
  sessionsAbove,
  stateAndPage,
  type UnreadSessions,
  unreadSessions,
} from './checkSession.ts';
import { checkText } from './checkText.ts';
import { collectScrubRoots } from './engineRuntime.ts';
import {
  ENGINE_MCP_TOOL_NAMES,
  ENGINE_MCP_TOOLS,
  handleEngineMcpToolCall,
  NOT_FOR_THIS_AGENT,
  type ToldAbout,
  toldFrom,
} from './mcpEngine.ts';
import { answerStateless, isStateless, SERVER_INFO } from './mcpStateless.ts';
import { salidiumHome } from './shared.ts';

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface HandleMcpOptions {
  cwd?: string;
}

export interface FileDependent {
  path: string;
  edgeKind: string;
  importedSymbols: string[];
  overlay?: 'working-tree';
}

export interface RelatedTest {
  path: string;
  distance: 1 | 2;
  via: string | null;
  importedSymbols: string[];
  overlay?: 'working-tree';
}

export interface FileImpactTargetReport {
  file: string;
  relativePath: string | null;
  status: 'linked' | 'not-in-map' | 'outside-repository' | 'repository-not-mapped';
  role: 'test' | 'production';
  overlay?: 'working-tree';
  exports: string[];
  modules: Array<{
    id: string;
    name: string | null;
    manifest: string;
    ecosystem: string;
  }>;
  imports: Array<{
    kind: 'file' | 'module' | 'external-package' | 'builtin';
    path: string | null;
    name: string | null;
    edgeKind: string;
    importedSymbols: string[];
    overlay?: 'working-tree';
  }>;
  /** Whether `dependents` and `relatedTests` name everything there is. If not, `missing` says why. */
  answer: 'complete' | 'incomplete';
  missing: string[];
  /** Null when none was found: that is not known, not none. */
  dependents: FileDependent[] | null;
  relatedTests: RelatedTest[] | null;
  activePeerSessions: Array<{
    sessionId: string;
    title?: string;
    status: SessionStatus;
    sameWorktree: boolean;
    worktreeRoot?: string;
    branch?: string;
    touchedTarget: boolean;
    touchedCallers: string[];
  }>;
}

export interface FileImpactResult {
  repository: {
    root: string | null;
    worktreeRoot: string | null;
    status: 'mapped' | 'not-opted-in' | 'no-cached-map';
    commit: string | null;
  };
  files: FileImpactTargetReport[];
  /** At work here, and missing in `activePeerSessions`. */
  unreadSessions?: UnreadSessions;
}

export interface RepoCoordinationSessionItem {
  sessionId: string;
  provider: string;
  title?: string;
  status: SessionStatus;
  worktreeRoot: string;
  branch?: string;
  startedAt?: string;
  lastEventAt?: string;
  editedFiles: string[];
  unverifiedFiles: string[];
  grounding: {
    counts: ReturnType<typeof projectSession>['grounding']['counts'];
    stalePlan: boolean;
  };
}

export interface SameWorktreeCollisionEntry {
  path: string;
  relativePath: string;
  worktreeRoot: string;
  risk: 'high';
  hasActiveSession: boolean;
  sessions: Array<{
    sessionId: string;
    title?: string;
    status: SessionStatus;
    branch?: string;
    verifiedAfter: boolean;
    lastChangedAt: string;
  }>;
}

export interface CrossWorktreeCollisionEntry {
  path: string;
  relativePath: string;
  worktrees: string[];
  branches: string[];
  risk: 'branch-overlap';
  hasActiveSession: boolean;
  sessions: Array<{
    sessionId: string;
    title?: string;
    status: SessionStatus;
    worktreeRoot: string;
    branch?: string;
    path: string;
    verifiedAfter: boolean;
    lastChangedAt: string;
  }>;
}

export interface RepoCoordinationResult {
  repositoryRoot: string;
  activeSessions: RepoCoordinationSessionItem[];
  recentSessions: RepoCoordinationSessionItem[];
  sessions: RepoCoordinationSessionItem[];
  collisions: {
    sameWorktree: SameWorktreeCollisionEntry[];
    crossWorktree: CrossWorktreeCollisionEntry[];
  };
  flags: {
    unverifiedFiles: Array<{ sessionId: string; path: string }>;
  };
  /** In none of the lists above. */
  unreadSessions?: UnreadSessions;
}

const FILE_EDGE_SET = new Set<string>(FILE_EDGE_KINDS);

function indexProjectMap(map: ProjectMap): {
  nodes: Map<string, MapNode>;
  outgoing: Map<string, MapEdge[]>;
  incoming: Map<string, MapEdge[]>;
} {
  const nodes = new Map<string, MapNode>();
  const outgoing = new Map<string, MapEdge[]>();
  const incoming = new Map<string, MapEdge[]>();

  for (const n of map.nodes) {
    nodes.set(n.id, n);
  }
  for (const e of map.edges) {
    const out = outgoing.get(e.from);
    if (out) out.push(e);
    else outgoing.set(e.from, [e]);

    const inc = incoming.get(e.to);
    if (inc) inc.push(e);
    else incoming.set(e.to, [e]);
  }
  return { nodes, outgoing, incoming };
}

const LINK_FAMILY: Readonly<Record<string, readonly string[]>> = {
  typescript: ['typescript', 'javascript'],
  javascript: ['typescript', 'javascript'],
  python: ['python'],
  go: ['go'],
};

/** Files that hold imports the map does not read. */
const COMPONENT_FILE = /\.(?:vue|svelte|astro|mdx)$/i;

/** Why the users of one file may not all be in the map. Empty when nothing is known to be missing. */
function missingLinks(map: ProjectMap, file: FileNode, headCommit: string | undefined): string[] {
  const { coverage } = map;
  const family = LINK_FAMILY[file.language];
  if (!family) return [`Links between ${file.language} files are not read.`];
  const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  const missing: string[] = [];
  if (map.repository.commit !== headCommit)
    missing.push(
      `The map is of commit ${map.repository.commit.slice(0, 12)}, which is not the one checked out.`,
    );
  let unread = 0;
  if (family.includes('typescript'))
    for (const node of map.nodes)
      if (node.kind === 'file' && COMPONENT_FILE.test(node.path)) unread += 1;
  for (const row of coverage.languages) {
    if (!family.includes(row.language)) continue;
    const { tooLarge, overBudget, declaration, symlink, missing: gone } = row.notParsed;
    unread += tooLarge + overBudget + declaration + symlink + gone;
  }
  if (unread > 0)
    missing.push(`${count(unread, 'file was', 'files were')} not read for its links.`);
  const languages = new Map(
    map.nodes.flatMap((node) => (node.kind === 'file' ? [[node.id, node.language] as const] : [])),
  );
  const unresolved = coverage.unresolved.items.filter((item) =>
    family.includes(languages.get(item.from) ?? ''),
  ).length;
  if (unresolved > 0 || coverage.unresolved.truncated)
    missing.push(
      `${count(unresolved, 'import leads', 'imports lead')} to no file of the repository that could be named.`,
    );
  // Computed imports and broken project files are counted for the whole map, not by language.
  const computed = coverage.dynamicImportsWithoutLiteral;
  if (computed > 0)
    missing.push(`${count(computed, 'import computes', 'imports compute')} the name of its file.`);
  const broken = coverage.manifestErrors.count;
  if (broken > 0)
    missing.push(`${count(broken, 'project file', 'project files')} could not be read.`);
  const outside = new Set<string>();
  const own = new Set(file.path.replace(/\.[^/]*$/, '').split('/'));
  for (const edge of map.edges) {
    const [, kind, name = ''] = /^(package|builtin):(.*)$/s.exec(edge.to) ?? [];
    if (!kind || !family.includes(languages.get(edge.from) ?? '')) continue;
    // `@/` and `~/` are no names a package can have: they are aliases nobody could follow.
    if (own.has(name.split('/')[0] ?? '') || /^[@~#]\//.test(name)) outside.add(name);
  }
  if (outside.size > 0)
    missing.push(
      `Imports of ${[...outside].slice(0, 3).join(', ')} were taken for a package from outside, and may mean this file.`,
    );
  if (/(?:^|\/)__init__\.pyi?$/.test(file.path))
    missing.push('Importing any module of this package runs this file too.');
  if (file.language === 'go')
    missing.push('Files of one Go package, its tests included, use each other without an import.');
  return missing;
}

export function computeFileImpactSync(
  home: string,
  input: { files: readonly string[]; cwd?: string; leaveOut?: ReadonlySet<string> },
): FileImpactResult {
  const effectiveCwd = input.cwd ?? process.cwd();
  const optedInRepos = safeListOptedInRepositories(home);

  const firstProbe =
    input.files[0] !== undefined
      ? isAbsolute(input.files[0])
        ? input.files[0]
        : resolve(effectiveCwd, input.files[0])
      : effectiveCwd;

  const gitRoots =
    resolveGitRootsSync(firstProbe, optedInRepos) ??
    resolveGitRootsSync(effectiveCwd, optedInRepos);

  const mainRoot = gitRoots?.mainRoot ?? null;
  const worktreeRoot = gitRoots?.worktreeRoot ?? null;

  const optedRepo = mainRoot
    ? optedInRepos.find(
        (r) =>
          (normalizeComparePath(r.root) ?? r.root) === (normalizeComparePath(mainRoot) ?? mainRoot),
      )
    : undefined;

  const { peers, unread } = loadRepoPeerSessionsSync(home, mainRoot ?? undefined, {
    limit: 30,
    ...(input.leaveOut ? { leaveOut: input.leaveOut } : {}),
  });
  const activePeers = peers.filter(isAtWork);
  const silent = unreadSessions(
    unread.filter(isAtWork),
    (session) => `${session} at work in this project`,
  );

  let repoStatus: FileImpactResult['repository']['status'] = 'not-opted-in';
  let resolvedCommit: string | null = null;
  let headCommit: string | undefined;
  let overlaidMap: ProjectMap | undefined;
  let notLookedAt: string[] = [];

  if (optedRepo && worktreeRoot) {
    headCommit = readHeadCommitSync(gitRoots?.gitDir) ?? readHeadCommitSync(optedRepo.gitDir);
    const cached = loadCachedProjectMapSync(home, optedRepo, [headCommit]);
    if (!cached) {
      repoStatus = 'no-cached-map';
    } else {
      repoStatus = 'mapped';
      resolvedCommit = cached.commit;

      const priorityRelPaths: string[] = [];
      for (const rawFile of input.files) {
        const abs = isAbsolute(rawFile) ? rawFile : resolve(effectiveCwd, rawFile);
        const rel = relativeToRoot(abs, worktreeRoot);
        if (rel && !priorityRelPaths.includes(rel)) priorityRelPaths.push(rel);
      }
      for (const peer of peers) {
        if (
          peer.worktreeRoot &&
          (normalizeComparePath(peer.worktreeRoot) ?? peer.worktreeRoot) ===
            (normalizeComparePath(worktreeRoot) ?? worktreeRoot)
        ) {
          for (const key of peer.filesByKey.keys()) {
            if (!key.startsWith('/') && !priorityRelPaths.includes(key)) {
              priorityRelPaths.push(key);
            }
          }
        }
      }

      ({ map: overlaidMap, left: notLookedAt } = mapOfFolderSync(
        new DaemonProjectMapService({ home }),
        cached.map,
        { worktreeRoot, mainRoot: optedRepo.root },
        priorityRelPaths,
      ));
    }
  }

  const index = overlaidMap ? indexProjectMap(overlaidMap) : undefined;

  const computePeersForFile = (
    relPath: string | null,
    callerPaths: readonly string[],
  ): FileImpactTargetReport['activePeerSessions'] => {
    if (!relPath) return [];
    const out: FileImpactTargetReport['activePeerSessions'] = [];
    for (const peer of activePeers) {
      const touchedTarget = peer.filesByKey.has(relPath);
      const touchedCallers = callerPaths.filter((c) => peer.filesByKey.has(c));
      if (!touchedTarget && touchedCallers.length === 0) continue;
      const sameWorktree = Boolean(
        worktreeRoot &&
          peer.worktreeRoot &&
          (normalizeComparePath(worktreeRoot) ?? worktreeRoot) ===
            (normalizeComparePath(peer.worktreeRoot) ?? peer.worktreeRoot),
      );
      out.push({
        sessionId: peer.summary.id,
        ...(peer.summary.title ? { title: peer.summary.title } : {}),
        status: peer.status,
        sameWorktree,
        ...(peer.worktreeRoot ? { worktreeRoot: peer.worktreeRoot } : {}),
        ...(peer.branch ? { branch: peer.branch } : {}),
        touchedTarget,
        touchedCallers,
      });
    }
    return out;
  };

  const fileReports: FileImpactTargetReport[] = input.files.map((rawFile) => {
    const absFile = isAbsolute(rawFile) ? rawFile : resolve(effectiveCwd, rawFile);
    const relPath = worktreeRoot ? (relativeToRoot(absFile, worktreeRoot) ?? null) : null;

    if (!worktreeRoot || !relPath) {
      return {
        file: rawFile,
        relativePath: null,
        status: 'outside-repository',
        role: 'production',
        exports: [],
        modules: [],
        imports: [],
        answer: 'incomplete',
        missing: ['The file is in no repository that was found.'],
        dependents: null,
        relatedTests: null,
        activePeerSessions: [],
      };
    }

    if (repoStatus !== 'mapped' || !index || !overlaidMap) {
      return {
        file: rawFile,
        relativePath: relPath,
        status: 'repository-not-mapped',
        role: 'production',
        exports: [],
        modules: [],
        imports: [],
        answer: 'incomplete',
        missing: ['There is no project map of this repository.'],
        dependents: null,
        relatedTests: null,
        activePeerSessions: computePeersForFile(relPath, []),
      };
    }

    const maybeNode = index.nodes.get(fileNodeId(relPath));
    if (maybeNode?.kind !== 'file') {
      return {
        file: rawFile,
        relativePath: relPath,
        status: 'not-in-map',
        role: 'production',
        exports: [],
        modules: [],
        imports: [],
        answer: 'incomplete',
        missing: ['The map does not hold this file.'],
        dependents: null,
        relatedTests: null,
        activePeerSessions: computePeersForFile(relPath, []),
      };
    }

    const fileNode: FileNode = maybeNode;
    const modules: FileImpactTargetReport['modules'] = [];
    for (const inc of index.incoming.get(fileNode.id) ?? []) {
      if (inc.kind !== 'contains' && inc.kind !== 'compiles') continue;
      const modNode = index.nodes.get(inc.from);
      if (modNode?.kind === 'module') {
        const mn: ModuleNode = modNode;
        modules.push({
          id: mn.id,
          name: mn.name,
          manifest: mn.manifest,
          ecosystem: mn.ecosystem,
        });
      }
    }
    modules.sort((a, b) => a.id.localeCompare(b.id));

    const imports: FileImpactTargetReport['imports'] = [];
    for (const outEdge of index.outgoing.get(fileNode.id) ?? []) {
      if (!FILE_EDGE_SET.has(outEdge.kind)) continue;
      const target = index.nodes.get(outEdge.to);
      if (!target) continue;
      const isOverlay =
        outEdge.overlay === 'working-tree' ||
        (target.kind === 'file' && target.overlay === 'working-tree');
      imports.push({
        kind: target.kind,
        path: target.kind === 'file' ? target.path : null,
        name: target.kind === 'file' ? null : target.name,
        edgeKind: outEdge.kind,
        importedSymbols: [...(outEdge.symbols ?? [])],
        ...(isOverlay ? { overlay: 'working-tree' as const } : {}),
      });
    }
    imports.sort((a, b) => (a.path ?? a.name ?? '').localeCompare(b.path ?? b.name ?? ''));

    const dependents: FileDependent[] = [];
    const relatedTestsMap = new Map<string, RelatedTest>();
    const prodCallerNodes: FileNode[] = [];

    for (const incEdge of index.incoming.get(fileNode.id) ?? []) {
      if (!FILE_EDGE_SET.has(incEdge.kind)) continue;
      const caller = index.nodes.get(incEdge.from);
      if (caller?.kind !== 'file' || caller.id === fileNode.id) continue;
      const isOverlay = incEdge.overlay === 'working-tree' || caller.overlay === 'working-tree';

      if (caller.role?.value === 'test') {
        relatedTestsMap.set(caller.path, {
          path: caller.path,
          distance: 1,
          via: null,
          importedSymbols: [...(incEdge.symbols ?? [])],
          ...(isOverlay ? { overlay: 'working-tree' as const } : {}),
        });
      } else {
        prodCallerNodes.push(caller);
        dependents.push({
          path: caller.path,
          edgeKind: incEdge.kind,
          importedSymbols: [...(incEdge.symbols ?? [])],
          ...(isOverlay ? { overlay: 'working-tree' as const } : {}),
        });
      }
    }

    // 2-hop test discovery through 1-hop production callers
    for (const prodCaller of prodCallerNodes) {
      for (const hop2Edge of index.incoming.get(prodCaller.id) ?? []) {
        if (!FILE_EDGE_SET.has(hop2Edge.kind)) continue;
        const hop2Caller = index.nodes.get(hop2Edge.from);
        if (hop2Caller?.kind !== 'file') continue;
        if (hop2Caller.role?.value !== 'test') continue;
        if (relatedTestsMap.has(hop2Caller.path)) continue;
        const isOverlay =
          hop2Edge.overlay === 'working-tree' || hop2Caller.overlay === 'working-tree';
        relatedTestsMap.set(hop2Caller.path, {
          path: hop2Caller.path,
          distance: 2,
          via: prodCaller.path,
          importedSymbols: [...(hop2Edge.symbols ?? [])],
          ...(isOverlay ? { overlay: 'working-tree' as const } : {}),
        });
      }
    }

    dependents.sort((a, b) => a.path.localeCompare(b.path));
    const relatedTests = [...relatedTestsMap.values()].sort(
      (a, b) => a.distance - b.distance || a.path.localeCompare(b.path),
    );

    const hop1CallerPaths = [
      ...dependents.map((d) => d.path),
      ...relatedTests.filter((t) => t.distance === 1).map((t) => t.path),
    ];

    const missing = [...missingLinks(overlaidMap, fileNode, headCommit), ...notLookedAt];
    // Nobody can be told from nobody found: code can name a file in ways that no import shows.
    const none = [
      ...(dependents.length === 0 ? ['file'] : []),
      ...(relatedTests.length === 0 ? ['test'] : []),
    ];
    if (none.length > 0)
      missing.push(
        `No ${none.join(' and no ')} that imports it was found, which does not prove that there is none.`,
      );
    const known = <T>(found: T[]): T[] | null => (found.length > 0 ? found : null);
    return {
      file: rawFile,
      relativePath: relPath,
      status: 'linked',
      role: fileNode.role?.value === 'test' ? 'test' : 'production',
      ...(fileNode.overlay ? { overlay: fileNode.overlay } : {}),
      exports: [...(fileNode.exports ?? [])],
      modules,
      imports,
      answer: missing.length > 0 ? 'incomplete' : 'complete',
      missing,
      dependents: known(dependents),
      relatedTests: known(relatedTests),
      activePeerSessions: computePeersForFile(relPath, hop1CallerPaths),
    };
  });

  return {
    repository: {
      root: optedRepo?.root ?? mainRoot,
      worktreeRoot,
      status: repoStatus,
      commit: resolvedCommit,
    },
    files: fileReports,
    ...(silent ? { unreadSessions: silent } : {}),
  };
}

export function computeRepoCoordinationSync(
  home: string,
  input: {
    cwd?: string;
    repoRoot?: string;
    limit?: number;
    leaveOut?: ReadonlySet<string>;
  } = {},
): RepoCoordinationResult {
  const probe = input.repoRoot ?? input.cwd ?? process.cwd();
  const optedInRepos = safeListOptedInRepositories(home);
  const gitRoots = resolveGitRootsSync(probe, optedInRepos);
  let resolvedMainRoot = gitRoots?.mainRoot ?? normalizeComparePath(probe) ?? resolve(probe);

  // If probe is a subdirectory of a repository recorded only in SQLite session summaries
  // (e.g. synthetic test paths without a `.git` folder), adopt the recorded repoRoot/mainRoot.
  if (!gitRoots) {
    const paths = daemonPaths(home);
    if (existsSync(paths.db)) {
      const store = new SqliteStore(paths.db, { readOnly: true });
      try {
        for (const s of store.listSessions(60)) {
          const candidateMain = s.worktree?.mainRoot ?? s.repoRoot;
          if (!candidateMain) continue;
          const normMain = normalizeComparePath(candidateMain) ?? candidateMain;
          if (
            pathsMatchOrContain(normMain, resolvedMainRoot) &&
            normMain.length < resolvedMainRoot.length
          ) {
            resolvedMainRoot = normMain;
            break;
          }
        }
      } finally {
        store.close();
      }
    }
  }

  const clampedLimit = Math.max(1, Math.min(100, Math.trunc(input.limit ?? 20)));
  const { peers: records, unread } = loadRepoPeerSessionsSync(home, resolvedMainRoot, {
    limit: clampedLimit,
    ...(input.leaveOut ? { leaveOut: input.leaveOut } : {}),
    includeCleanSessions: true,
  });

  const silent = unreadSessions(unread, (session) => `${session} of this project`);
  const sessions: RepoCoordinationSessionItem[] = [];
  const activeSessions: RepoCoordinationSessionItem[] = [];
  const recentSessions: RepoCoordinationSessionItem[] = [];

  const flags: RepoCoordinationResult['flags'] = {
    unverifiedFiles: [],
  };

  interface TouchEntry {
    sessionId: string;
    title?: string;
    status: SessionStatus;
    worktreeRoot: string;
    branch?: string;
    rawPath: string;
    verifiedAfter: boolean;
    lastChangedAt: string;
  }

  const touchesByRelativeKey = new Map<string, TouchEntry[]>();

  for (const rec of records) {
    const view = projectSession(rec.state);
    const worktreeRoot = rec.worktreeRoot ?? rec.state.cwd ?? resolvedMainRoot;
    const unverifiedFiles = view.changes.files.filter(isUnchecked).map((f) => f.path);

    for (const uf of unverifiedFiles) {
      flags.unverifiedFiles.push({ sessionId: rec.summary.id, path: uf });
    }
    const editedFiles: string[] = [];
    for (const [relKey, fileInfo] of rec.filesByKey) {
      editedFiles.push(fileInfo.rawPath);
      const list = touchesByRelativeKey.get(relKey) ?? [];
      list.push({
        sessionId: rec.summary.id,
        ...(rec.summary.title ? { title: rec.summary.title } : {}),
        status: rec.status,
        worktreeRoot,
        ...(rec.branch ? { branch: rec.branch } : {}),
        rawPath: fileInfo.rawPath,
        verifiedAfter: fileInfo.verifiedAfter,
        lastChangedAt: fileInfo.lastChangedAt,
      });
      touchesByRelativeKey.set(relKey, list);
    }

    const item: RepoCoordinationSessionItem = {
      sessionId: rec.summary.id,
      provider: rec.summary.provider,
      ...(rec.summary.title ? { title: rec.summary.title } : {}),
      status: rec.status,
      worktreeRoot,
      ...(rec.branch ? { branch: rec.branch } : {}),
      ...(rec.state.startedAt ? { startedAt: rec.state.startedAt } : {}),
      ...(rec.state.lastEventAt ? { lastEventAt: rec.state.lastEventAt } : {}),
      editedFiles,
      unverifiedFiles,
      grounding: {
        counts: view.grounding.counts,
        stalePlan: view.grounding.stalePlan,
      },
    };

    sessions.push(item);
    if (item.status === 'working' || item.status === 'waiting') {
      activeSessions.push(item);
    } else {
      recentSessions.push(item);
    }
  }

  const sameWorktree: SameWorktreeCollisionEntry[] = [];
  const crossWorktree: CrossWorktreeCollisionEntry[] = [];

  for (const [relKey, touches] of touchesByRelativeKey) {
    if (touches.length < 2) continue;

    const byWorktree = new Map<string, TouchEntry[]>();
    for (const t of touches) {
      const normWt = normalizeComparePath(t.worktreeRoot) ?? t.worktreeRoot;
      const bucket = byWorktree.get(normWt) ?? [];
      bucket.push(t);
      byWorktree.set(normWt, bucket);
    }

    for (const [wtRoot, wtTouches] of byWorktree) {
      if (wtTouches.length >= 2) {
        const primaryRaw = wtTouches[0]?.rawPath ?? relKey;
        sameWorktree.push({
          path: primaryRaw,
          relativePath: relKey,
          worktreeRoot: wtRoot,
          risk: 'high',
          hasActiveSession: wtTouches.some((t) => t.status === 'working' || t.status === 'waiting'),
          sessions: wtTouches.map((t) => ({
            sessionId: t.sessionId,
            ...(t.title ? { title: t.title } : {}),
            status: t.status,
            ...(t.branch ? { branch: t.branch } : {}),
            verifiedAfter: t.verifiedAfter,
            lastChangedAt: t.lastChangedAt,
          })),
        });
      }
    }

    if (byWorktree.size >= 2) {
      const worktrees = [...byWorktree.keys()];
      const branches = Array.from(
        new Set(touches.map((t) => t.branch).filter((b): b is string => Boolean(b))),
      );
      crossWorktree.push({
        path: relKey,
        relativePath: relKey,
        worktrees,
        branches,
        risk: 'branch-overlap',
        hasActiveSession: touches.some((t) => t.status === 'working' || t.status === 'waiting'),
        sessions: touches.map((t) => ({
          sessionId: t.sessionId,
          ...(t.title ? { title: t.title } : {}),
          status: t.status,
          worktreeRoot: t.worktreeRoot,
          ...(t.branch ? { branch: t.branch } : {}),
          path: t.rawPath,
          verifiedAfter: t.verifiedAfter,
          lastChangedAt: t.lastChangedAt,
        })),
      });
    }
  }

  sameWorktree.sort(
    (a, b) =>
      Number(b.hasActiveSession) - Number(a.hasActiveSession) || a.path.localeCompare(b.path),
  );
  crossWorktree.sort(
    (a, b) =>
      Number(b.hasActiveSession) - Number(a.hasActiveSession) ||
      a.relativePath.localeCompare(b.relativePath),
  );

  return {
    repositoryRoot: resolvedMainRoot,
    activeSessions,
    recentSessions,
    sessions,
    collisions: {
      sameWorktree,
      crossWorktree,
    },
    flags,
    ...(silent ? { unreadSessions: silent } : {}),
  };
}

/**
 * The MCP versions with a handshake this server speaks, oldest first. 2025-03-26 is left out,
 * because it asks a server to take several messages at once. For the one without, see
 * `mcpStateless.ts`.
 */
const PROTOCOL_VERSIONS = ['2024-11-05', '2025-06-18', '2025-11-25'] as const;

/** The version asked for, or the newest one before it, which such an agent is likely to know. */
function agreedProtocolVersion(asked: unknown): string {
  const known = PROTOCOL_VERSIONS.filter((version) => version <= String(asked ?? ''));
  return known.at(-1) ?? PROTOCOL_VERSIONS[0];
}

const answered = (req: JsonRpcRequest, result: Record<string, unknown>) => ({
  jsonrpc: '2.0',
  id: req.id,
  result,
});

/** Whether an agent may be told of a session: by its folder, and outside a repository by its files. */
async function mayTellOf(id: string, home: string, about: ToldAbout): Promise<boolean> {
  const state = loadRunState(home, id);
  if (!state) return true;
  const folder = state.worktree?.root ?? state.repoRoot ?? state.cwd;
  if (folder) {
    const there = await about(folder);
    if (!there.told || there.inRepository) return there.told;
  }
  for (const { path } of Object.values(state.files)) {
    if (!isAbsolute(path) && !state.cwd) continue;
    if (!(await about(resolve(state.cwd ?? '/', path))).told) return false;
  }
  return true;
}

/** What an agent asks a tool about, when it may be told of that. */
interface Asked {
  about: ToldAbout;
  /** Sessions that ran above its repository, and changed another one that it may not be told of. */
  leaveOut: ReadonlySet<string>;
}

/** Null when a folder or a file was named that is not for this agent. */
async function whatIsAsked(
  rawArgs: Record<string, unknown>,
  home: string,
  options: HandleMcpOptions,
): Promise<Asked | null> {
  const startedIn = resolve(options.cwd ?? process.cwd());
  const about = toldFrom(startedIn, home);
  const text = (value: unknown) => (typeof value === 'string' && value.trim()) || undefined;
  const cwd = resolve(startedIn, folderOf(rawArgs, options));
  const files = Array.isArray(rawArgs.files) ? rawArgs.files.filter((f) => text(f)) : [];
  const repoRoot = resolve(startedIn, text(rawArgs.repoRoot) ?? cwd);
  for (const path of [cwd, repoRoot, ...files.map((file) => resolve(cwd, file))]) {
    if (!(await about(path)).told) return null;
  }
  const leaveOut = new Set<string>();
  for (const { id } of sessionsAbove(home, repoRoot)) {
    if (!(await mayTellOf(id, home, about).catch(() => false))) leaveOut.add(id);
  }
  return { about, leaveOut };
}

/** The session that a tool was asked about, or why there is none. */
async function sessionAskedFor(
  rawArgs: Record<string, unknown>,
  home: string,
  cwd: string,
  about: ToldAbout,
): Promise<{ id: string; since: string | undefined; none: string } | { missing: string }> {
  const given = (value: unknown) => (typeof value === 'string' && value.trim()) || undefined;
  const sessionId = given(rawArgs.sessionId);
  const none = sessionId
    ? `No session has the id ${sessionId}, or an id that starts or ends with it.`
    : 'No session is recorded for this folder. Name one with sessionId.';
  try {
    // By id only, and ids alone in the answer: an agent asks about the work it is in, and the
    // names and folders of other work are not for it.
    const id = findSessionId(home, sessionId, { cwd, idOnly: true });
    return id && (await mayTellOf(id, home, about))
      ? { id, since: given(rawArgs.since), none }
      : { missing: none };
  } catch (error) {
    if (!(error instanceof SeveralSessionsError)) throw error;
    const ids: string[] = [];
    for (const { id } of error.sessions) {
      if (ids.length < 5 && (await mayTellOf(id, home, about).catch(() => false))) ids.push(id);
    }
    const [only] = ids;
    if (only === undefined) return { missing: none };
    // The others are not for this agent, and that there are any is not told.
    if (ids.length === 1) return { id: only, since: given(rawArgs.since), none };
    return {
      missing: `More than one session has such an id. Name one of these: ${ids.join(', ')}.`,
    };
  }
}

const notFound = (req: JsonRpcRequest, text: string) =>
  answered(req, { isError: true, content: [{ type: 'text', text }] });

/** Why there is no answer, without the folders of this disk that an error can name. */
function whyNoAnswer(error: unknown, home: string, cwd: string | undefined): string {
  const reason = (error instanceof Error ? error.message : String(error)).replace(/\.$/, '');
  const damaged = storeDamage(error)
    ? '. The store of the recorded sessions is damaged, and `npx salidium status` says what to do'
    : '';
  const roots = collectScrubRoots(home, cwd);
  return scrubText(`Salidium could not answer: ${reason}${damaged}.`, roots, 2_000);
}

async function answerCheckSession(
  req: JsonRpcRequest,
  home: string,
  options: HandleMcpOptions,
  { about, leaveOut }: Asked,
) {
  const rawArgs = (req.params?.arguments ?? {}) as Record<string, unknown>;
  const asked = await sessionAskedFor(rawArgs, home, folderOf(rawArgs, options), about);
  if ('missing' in asked) return notFound(req, asked.missing);
  const read = await stateAndPage(home, asked.id);
  if (!read) return notFound(req, asked.none);
  const { state, page } = read;
  const understanding = resolveLocalSessionUnderstanding(home, state, leaveOut);
  const { result, failed } = evaluateSessionDrift(state, { since: asked.since, ...understanding });
  const text = checkText(page, result, {
    outcome: { drift: 'hasDrift is true', none: 'hasDrift is false' },
    failed,
  });
  return answered(req, {
    isError: false,
    content: [{ type: 'text', text }],
    structuredContent: result,
  });
}

/** The folder a tool was asked from. */
const folderOf = ({ cwd }: Record<string, unknown>, options: HandleMcpOptions): string =>
  (typeof cwd === 'string' && cwd.trim()) || (options.cwd ?? process.cwd());

async function handleMcpRequest(
  req: JsonRpcRequest,
  home: string,
  options: HandleMcpOptions,
  { about, leaveOut }: Asked,
): Promise<Record<string, unknown> | null> {
  if (req.method === 'notifications/initialized' || req.id === undefined) {
    return null;
  }

  if (req.method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id: req.id,
      result: {
        protocolVersion: agreedProtocolVersion(req.params?.protocolVersion),
        capabilities: {
          tools: {},
        },
        serverInfo: SERVER_INFO,
      },
    };
  }

  if (req.method === 'ping') return { jsonrpc: '2.0', id: req.id, result: {} };

  if (req.method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id: req.id,
      result: {
        tools: [
          {
            name: 'salidium_check_session',
            description:
              'Return what is recorded of a session, in the sentences of its page: the last run of each check with its result, later changes, how many files changed, commits, and which steps of the plan are open. Below that, why `hasDrift` is true or false: checks that failed and have not passed since, files not covered by a full test run, type check or build that passed after the last change, or a check failed later, and unchanged files that import such a file (needs a project map; with another `since`, any file that changed in that time). At the end, other sessions at work on the same files.',
            inputSchema: {
              type: 'object',
              properties: {
                sessionId: {
                  type: 'string',
                  description:
                    'Optional session ID (defaults to the newest session of this folder or repository)',
                },
                since: {
                  type: 'string',
                  description: 'Delta scope: last-pass, prev-turn, baseline, or sequence number',
                },
                cwd: {
                  type: 'string',
                  description:
                    'Optional working directory used to select the matching session when sessionId is omitted',
                },
              },
            },
          },
          {
            name: 'salidium_get_brief',
            description:
              'Return the 4-move CanvasSpec, claim/plan grounding summary, session freshness, SessionDeltaSummary, and SteeringBrief for a session.',
            inputSchema: {
              type: 'object',
              properties: {
                sessionId: {
                  type: 'string',
                  description:
                    'Optional session ID (defaults to the newest session of this folder or repository)',
                },
                since: {
                  type: 'string',
                  description: 'Delta scope: last-pass, prev-turn, baseline, or sequence number',
                },
                cwd: {
                  type: 'string',
                  description:
                    'Optional working directory used to select the matching session when sessionId is omitted',
                },
              },
            },
          },
          {
            name: 'salidium_file_impact',
            description:
              'Query pre-edit and mid-edit architectural blast radius for candidate files using cached project maps + live working-tree overlay: exported symbols, upstream imports, 1-hop production dependents, 1-hop/2-hop related test files to run, and active peer sessions touching those files. `answer` says whether every user and test is named; when it is `incomplete`, `missing` says why, and null means not known, never none.',
            inputSchema: {
              type: 'object',
              required: ['files'],
              properties: {
                files: {
                  type: 'array',
                  items: { type: 'string' },
                  description:
                    'Candidate file paths (absolute or relative to cwd) to inspect before or while editing',
                },
                cwd: {
                  type: 'string',
                  description:
                    'Optional working directory used to resolve relative file paths and git worktree',
                },
              },
            },
          },
          {
            name: 'salidium_repo_coordination',
            description:
              'Return a live multi-agent coordination and causal freshness overview across a repository: active and recent sessions across worktrees, same-worktree vs cross-worktree file collision matrix, and unverified files.',
            inputSchema: {
              type: 'object',
              properties: {
                cwd: {
                  type: 'string',
                  description: 'Optional working directory inside the target repository',
                },
                repoRoot: {
                  type: 'string',
                  description: 'Optional explicit repository root path',
                },
                limit: {
                  type: 'number',
                  description: 'Maximum number of repository sessions to inspect (default 20)',
                },
              },
            },
          },
          ...ENGINE_MCP_TOOLS,
        ],
      },
    };
  }

  if (req.method === 'tools/call') {
    const toolName = String(req.params?.name ?? '');
    const rawArgs = (req.params?.arguments ?? {}) as Record<string, unknown>;
    const effectiveCwd = folderOf(rawArgs, options);

    if (toolName === 'salidium_get_brief') {
      const asked = await sessionAskedFor(rawArgs, home, effectiveCwd, about);
      if ('missing' in asked) return notFound(req, asked.missing);
      const state = loadRunState(home, asked.id);
      if (!state) return notFound(req, asked.none);
      const understanding = resolveLocalSessionUnderstanding(home, state, leaveOut);
      const driftResult = evaluateSessionDriftFromState(state, {
        since: asked.since,
        ...understanding,
      });

      const view = projectSession(state);
      const brief = composeCanvasSpec(view, {
        links: understanding.links,
        delta: driftResult.delta,
      });
      const briefPayload = {
        sessionId: state.sessionId,
        brief,
        grounding: view.grounding,
        freshness: understanding.freshness,
        delta: driftResult.delta,
        steeringBrief: driftResult.steeringBrief,
      };
      return {
        jsonrpc: '2.0',
        id: req.id,
        result: {
          isError: false,
          content: [
            {
              type: 'text',
              text: JSON.stringify(briefPayload, null, 2),
            },
          ],
          structuredContent: briefPayload,
        },
      };
    }

    if (toolName === 'salidium_file_impact') {
      if (!Array.isArray(rawArgs.files)) {
        return {
          jsonrpc: '2.0',
          id: req.id,
          result: {
            isError: true,
            content: [
              {
                type: 'text',
                text: 'salidium_file_impact requires a `files` array of file paths.',
              },
            ],
          },
        };
      }
      const files = rawArgs.files.filter((f): f is string => typeof f === 'string' && f.length > 0);
      const impact = computeFileImpactSync(home, { files, cwd: effectiveCwd, leaveOut });
      return {
        jsonrpc: '2.0',
        id: req.id,
        result: {
          isError: false,
          content: [
            {
              type: 'text',
              text: JSON.stringify(impact, null, 2),
            },
          ],
          structuredContent: impact,
        },
      };
    }

    if (toolName === 'salidium_repo_coordination') {
      const repoRoot =
        typeof rawArgs.repoRoot === 'string' && rawArgs.repoRoot.trim().length > 0
          ? rawArgs.repoRoot.trim()
          : undefined;
      const limit =
        typeof rawArgs.limit === 'number' && Number.isFinite(rawArgs.limit)
          ? rawArgs.limit
          : undefined;
      const coordination = computeRepoCoordinationSync(home, {
        cwd: effectiveCwd,
        leaveOut,
        ...(repoRoot ? { repoRoot } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
      return {
        jsonrpc: '2.0',
        id: req.id,
        result: {
          isError: false,
          content: [
            {
              type: 'text',
              text: JSON.stringify(coordination, null, 2),
            },
          ],
          structuredContent: coordination,
        },
      };
    }

    return {
      jsonrpc: '2.0',
      id: req.id,
      error: {
        code: -32602,
        message: `Unknown tool: ${toolName}`,
      },
    };
  }

  return {
    jsonrpc: '2.0',
    id: req.id,
    error: {
      code: -32601,
      message: `Method not found: ${req.method}`,
    },
  };
}

async function warmUncachedMapIfOptedIn(
  req: JsonRpcRequest,
  home: string,
  defaultCwd: string,
): Promise<void> {
  if (req.method !== 'tools/call') return;
  const toolName = String(req.params?.name ?? '');
  if (
    toolName !== 'salidium_file_impact' &&
    toolName !== 'salidium_check_session' &&
    toolName !== 'salidium_get_brief'
  ) {
    return;
  }
  const rawArgs = (req.params?.arguments ?? {}) as Record<string, unknown>;
  const cwd =
    typeof rawArgs.cwd === 'string' && rawArgs.cwd.trim().length > 0
      ? rawArgs.cwd.trim()
      : defaultCwd;
  const firstFile =
    toolName === 'salidium_file_impact' &&
    Array.isArray(rawArgs.files) &&
    typeof rawArgs.files[0] === 'string'
      ? isAbsolute(rawArgs.files[0])
        ? rawArgs.files[0]
        : resolve(cwd, rawArgs.files[0])
      : cwd;

  const optedInRepos = safeListOptedInRepositories(home);
  if (optedInRepos.length === 0) return;

  const gitRoots =
    resolveGitRootsSync(firstFile, optedInRepos) ?? resolveGitRootsSync(cwd, optedInRepos);
  if (!gitRoots) return;

  const optedRepo = optedInRepos.find(
    (r) =>
      (normalizeComparePath(r.root) ?? r.root) ===
      (normalizeComparePath(gitRoots.mainRoot) ?? gitRoots.mainRoot),
  );
  if (!optedRepo) return;

  const existing = loadCachedProjectMapSync(home, optedRepo, [
    readHeadCommitSync(optedRepo.gitDir),
  ]);
  if (existing) return;

  try {
    const commit = await readHeadCommit(optedRepo.gitDir);
    if (!commit) return;
    const service = new DaemonProjectMapService({ home });
    await service.getMap(optedRepo.root, commit);
  } catch {
    // Fall through to synchronous handler which reports no-cached-map cleanly.
  }
}

export async function handleMcpRequestAsync(
  req: JsonRpcRequest,
  home: string = salidiumHome,
  options: HandleMcpOptions = {},
): Promise<Record<string, unknown> | null> {
  if (req.method === 'notifications/initialized' || req.id === undefined) {
    return null;
  }
  if (isStateless(req)) return answerStateless(req, (same) => answerOlder(same, home, options));
  return answerOlder(req, home, options);
}

const SESSION_TOOL_NAMES = new Set([
  'salidium_check_session',
  'salidium_get_brief',
  'salidium_file_impact',
  'salidium_repo_coordination',
]);

async function answerOlder(
  req: JsonRpcRequest,
  home: string,
  options: HandleMcpOptions,
): Promise<Record<string, unknown> | null> {
  try {
    return await answerRequest(req, home, options);
  } catch (error) {
    if (req.method !== 'tools/call') throw error;
    return notFound(req, whyNoAnswer(error, home, options.cwd));
  }
}

async function answerRequest(
  req: JsonRpcRequest,
  home: string,
  options: HandleMcpOptions,
): Promise<Record<string, unknown> | null> {
  let asked: Asked = { about: toldFrom(options.cwd ?? process.cwd(), home), leaveOut: new Set() };
  if (req.method === 'tools/call') {
    const toolName = String(req.params?.name ?? '');
    if (SESSION_TOOL_NAMES.has(toolName)) {
      const rawArgs = (req.params?.arguments ?? {}) as Record<string, unknown>;
      const forThisAgent = await whatIsAsked(rawArgs, home, options);
      if (!forThisAgent) return notFound(req, NOT_FOR_THIS_AGENT);
      asked = forThisAgent;
    }
    if (toolName === 'salidium_check_session') return answerCheckSession(req, home, options, asked);
    if (ENGINE_MCP_TOOL_NAMES.has(toolName)) {
      const rawArgs = (req.params?.arguments ?? {}) as Record<string, unknown>;
      return handleEngineMcpToolCall(req.id, toolName, rawArgs, home, options.cwd ?? process.cwd());
    }
  }
  return handleMcpRequest(req, home, options, asked);
}

/** The request an agent no longer waits for, when `line` says so. It must then get no answer. */
function cancelledRequest(line: string): unknown {
  if (!line.includes('notifications/cancelled')) return undefined;
  try {
    const message = JSON.parse(line) as JsonRpcRequest;
    return message.method === 'notifications/cancelled' ? message.params?.requestId : undefined;
  } catch {
    return undefined;
  }
}

/** What `mcp install` registers for npx starts in the root folder. See `NPX_FROM_ROOT`. */
function goBackToTheProject(): void {
  const project = process.env.SALIDIUM_STARTED_IN;
  delete process.env.SALIDIUM_STARTED_IN;
  if (!project || !isAbsolute(project)) return;
  try {
    process.chdir(project);
  } catch {
    // It is gone. A tool that names a folder still works.
  }
}

export async function runMcpCommand(
  home: string = salidiumHome,
  options: HandleMcpOptions = {},
): Promise<number> {
  goBackToTheProject();
  const defaultCwd = options.cwd ?? process.cwd();
  const rl = createInterface({
    input: process.stdin,
    terminal: false,
  });
  // Requests are answered one after another. This hears about a cancellation while one is at work.
  const cancelled: unknown[] = [];
  rl.on('line', (line) => {
    const id = cancelledRequest(line);
    if (id !== undefined) cancelled.push(id);
  });
  // Nobody would get an answer any more, also not to what is already here.
  let heard = true;
  const end = () => {
    heard = false;
    rl.close();
  };
  process.stdout.once('error', end);

  for await (const line of rl) {
    if (!heard) break;
    const trimmed = line.trim();
    if (!trimmed) continue;
    const done = cancelledRequest(trimmed);
    if (done !== undefined) {
      // What it was about came before it, so the next request with this number is a new one.
      cancelled.splice(cancelled.indexOf(done), 1);
      continue;
    }
    const refuse = (id: unknown, code: number, message: string) =>
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })}\n`);
    let req: JsonRpcRequest;
    try {
      req = JSON.parse(trimmed) as JsonRpcRequest;
    } catch (error) {
      refuse(null, -32700, error instanceof Error ? error.message : 'Parse error');
      continue;
    }
    if (typeof req !== 'object' || req === null || Array.isArray(req)) {
      refuse(null, -32600, 'Invalid request: it is not a JSON object');
      continue;
    }
    if (cancelled.includes(req.id)) continue;
    try {
      await warmUncachedMapIfOptedIn(req, home, defaultCwd);
      const response = await handleMcpRequestAsync(req, home, { cwd: defaultCwd });
      if (response && !cancelled.includes(req.id)) {
        process.stdout.write(`${JSON.stringify(response)}\n`);
      }
    } catch (error) {
      // What has no id is a notification, and nobody waits for its answer.
      if (req.id !== undefined && !cancelled.includes(req.id))
        refuse(req.id, -32603, whyNoAnswer(error, home, defaultCwd));
    }
  }
  process.stdout.off('error', end);
  return 0;
}
