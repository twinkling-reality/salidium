import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import {
  applyEvent,
  type CanvasLinksInput,
  type CompiledSteeringBrief,
  compileSteeringBrief,
  composeCanvasBrief,
  computeSessionDelta,
  createInitialState,
  effectiveStatus,
  ownEntry,
  projectSession,
  REDUCER_VERSION,
  type RunState,
  reviveState,
  type SessionDeltaScope,
  type SessionDeltaSummary,
  type SteeringIntent,
  WORKING_STALE_MS,
} from '@salidium/core';
import {
  DaemonProjectMapService,
  daemonPaths,
  listOptedInRepositories,
  ProjectMapCache,
  readDaemonJson,
  SqliteStore,
} from '@salidium/daemon';
import {
  type ChangedFile,
  type ExecutionLinks,
  FILE_EDGE_KINDS,
  type FileChangeKindInput,
  fileNodeId,
  linkExecution,
  type ObservedLocation,
  type ProjectMap,
  type RepositoryResolution,
  type RevisionAnchor,
  repositoriesOf,
  type SessionAnchors,
} from '@salidium/project-map';
import type {
  ConcurrentCollisionRef,
  CrossLaneOverlap,
  SessionFreshness,
  SessionGroundingSummary,
  SessionStatus,
  SessionSummary,
  SupersedingSessionRef,
} from '@salidium/protocol';
import { presenceOf, salidiumHome } from './shared.ts';

export const CHECK_SESSION_HELP = `Usage:
  salidium check-session [SESSION_ID] [--since=last-pass|prev-turn|baseline|<seq>] [--fail-on-drift] [--json]
  salidium check [SESSION_ID] [--since=last-pass] [--fail-on-drift] [--json]

Evaluates deterministic epistemic drift for a coding-agent session in <10ms:
  - Checks whether files were modified after the last passing verification (✓ -> ? invalidated)
  - Checks whether any verification regressed (✓ -> ✗)
  - Checks whether AST blast radius expanded with unverified 1-hop dependents
  - Checks whether agent claims or plan items are contradicted or announced-only
  - Checks whether active peer sessions collide on edited files across worktrees
When drift is detected, outputs a deterministic Counterfactual Steering Brief so the agent
can run the missing verification before finishing its turn.
`;

export interface CheckSessionResult {
  sessionId: string;
  since: string;
  hasDrift: boolean;
  counts: SessionDeltaSummary['counts'];
  unverifiedFiles: string[];
  unverifiedDependents: number;
  grounding: SessionGroundingSummary;
  freshness?: SessionFreshness;
  concurrentCollisions?: ConcurrentCollisionRef[];
  supersedingSessions?: SupersedingSessionRef[];
  delta: SessionDeltaSummary;
  steeringBrief: CompiledSteeringBrief;
}

export interface CheckSessionIo {
  out: (text: string) => void;
  err: (text: string) => void;
}

export interface LocalSessionUnderstanding {
  links: CanvasLinksInput;
  executionLinks: ExecutionLinks;
  freshness: SessionFreshness;
  crossLaneOverlaps: CrossLaneOverlap[];
  concurrentCollisions: ConcurrentCollisionRef[];
  supersedingSessions: SupersedingSessionRef[];
}

type OptedInRepoRecord = ReturnType<typeof listOptedInRepositories>[number];

const FILE_EDGE_SET = new Set<string>(FILE_EDGE_KINDS);
const HEX_OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const SCANNABLE_SOURCE_RE = /\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts|py|pyi|go|rs|swift|cs)$/i;
const SKIP_SCAN_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'bundle',
  'build',
  'coverage',
  '.next',
  'target',
  'vendor',
]);
const MAX_LOCAL_OVERLAY_CANDIDATES = 64;

export function normalizeComparePath(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const resolved = resolve(raw).replace(/\/+$/, '') || '/';
  try {
    return realpathSync(resolved).replace(/\/+$/, '') || '/';
  } catch {
    return resolved;
  }
}

export function pathsMatchOrContain(a: string, b: string): boolean {
  if (a === b) return true;
  if (a === '/' || b === '/') return false;
  return a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

export function relativeToRoot(filePath: string, root: string): string | undefined {
  const cleanRoot = root.replace(/\/+$/, '');
  const cleanFile = filePath.replace(/\\/g, '/');
  if (cleanRoot && cleanFile.startsWith(`${cleanRoot}/`)) {
    return cleanFile.slice(cleanRoot.length + 1);
  }
  const normRoot = normalizeComparePath(root);
  const normFile = normalizeComparePath(filePath);
  if (normRoot && normFile && normRoot !== '/' && normFile.startsWith(`${normRoot}/`)) {
    return normFile.slice(normRoot.length + 1);
  }
  return undefined;
}

export function selectSessionForCwd<
  T extends {
    id: string;
    cwd?: string;
    repoRoot?: string;
    worktree?: { root?: string };
    internal?: boolean;
  },
>(summaries: readonly T[], cwd?: string): T | undefined {
  const visible = summaries.filter((s) => !s.internal);
  if (visible.length === 0) return undefined;

  const targetCwd = normalizeComparePath(cwd ?? process.cwd());
  if (!targetCwd) return visible[0];

  const worktreeOrCwdMatch = visible.find((s) => {
    const scwd = normalizeComparePath(s.cwd);
    const wtRoot = normalizeComparePath(s.worktree?.root);
    return (
      (scwd !== undefined && pathsMatchOrContain(scwd, targetCwd)) ||
      (wtRoot !== undefined && pathsMatchOrContain(wtRoot, targetCwd))
    );
  });
  if (worktreeOrCwdMatch) return worktreeOrCwdMatch;

  const repoMatch = visible.find((s) => {
    const repo = normalizeComparePath(s.repoRoot);
    return repo !== undefined && pathsMatchOrContain(repo, targetCwd);
  });
  return repoMatch ?? visible[0];
}

function parseSinceScope(raw: string | undefined, turnCount: number): SessionDeltaScope {
  const val = (raw ?? 'last-pass').trim();
  if (!val || val === 'last-pass' || val === 'since-last-pass') {
    return { kind: 'since-last-pass', label: 'since last passing check' };
  }
  if (val === 'prev-turn' || val === 'last-turn') {
    const idx = Math.max(0, turnCount - 1);
    return { kind: 'turn', turnIndex: idx, label: `turn ${idx + 1}` };
  }
  if (val === 'baseline' || val === '0') {
    return { kind: 'since-seq', sinceSeq: 0, label: 'since session baseline' };
  }
  const num = Number.parseInt(val, 10);
  if (Number.isInteger(num) && num >= 0) {
    return { kind: 'since-seq', sinceSeq: num, label: `since seq ${num}` };
  }
  return { kind: 'since-last-pass', label: 'since last passing check' };
}

export function rehydrateRunStateFromOpenStore(
  store: SqliteStore,
  targetId: string,
  summaryHint?: SessionSummary,
): RunState | undefined {
  const checkpoint = store.latestCheckpoint(targetId, REDUCER_VERSION);
  let state: RunState;
  let afterSeq = 0;
  if (checkpoint) {
    state = reviveState(checkpoint.state);
    afterSeq = checkpoint.seq;
  } else {
    const summary = summaryHint ?? store.getSession(targetId);
    state = createInitialState({
      sessionId: targetId,
      provider: summary?.provider ?? 'claude-code',
      providerSessionId: summary?.providerSessionId ?? targetId,
    });
  }
  const events = store.eventsAfter(targetId, afterSeq);
  if (!checkpoint && events.length === 0) return undefined;
  for (const ev of events) {
    applyEvent(state, ev);
  }
  return state;
}

export function loadRunStateFromStore(
  home: string,
  requestedId?: string,
  options: { cwd?: string } = {},
): RunState | undefined {
  const paths = daemonPaths(home);
  if (!existsSync(paths.db)) return undefined;
  const store = new SqliteStore(paths.db, { readOnly: true });
  try {
    let targetId = requestedId;
    let summaryHint: SessionSummary | undefined;
    if (!targetId) {
      const summaries = store.listSessions(50);
      const selected = selectSessionForCwd(summaries, options.cwd);
      targetId = selected?.id;
      summaryHint = selected;
    } else {
      const wanted = targetId;
      const summaries = store.listSessions(200);
      const exact = summaries.find((s) => s.id === wanted || s.id.endsWith(wanted));
      if (exact) {
        targetId = exact.id;
        summaryHint = exact;
      }
    }
    if (!targetId) return undefined;
    return rehydrateRunStateFromOpenStore(store, targetId, summaryHint);
  } finally {
    store.close();
  }
}

export function safeListOptedInRepositories(home: string): OptedInRepoRecord[] {
  try {
    return listOptedInRepositories(home);
  } catch {
    return [];
  }
}

export function resolveGitRootsSync(
  candidatePath: string,
  optedInRepos: readonly OptedInRepoRecord[],
): { worktreeRoot: string; mainRoot: string; gitDir?: string } | undefined {
  const absStart = resolve(candidatePath);
  let current = absStart;
  try {
    const st = statSync(absStart);
    if (!st.isDirectory()) current = dirname(absStart);
  } catch {
    // Path may be a non-existent or synthetic file path; still walk parent directories.
  }

  for (;;) {
    const dotGit = join(current, '.git');
    try {
      const st = lstatSync(dotGit);
      if (st.isDirectory()) {
        const wtRoot = normalizeComparePath(current) ?? current;
        const gitDir = normalizeComparePath(dotGit) ?? dotGit;
        const opted = optedInRepos.find((r) => (normalizeComparePath(r.root) ?? r.root) === wtRoot);
        return {
          worktreeRoot: wtRoot,
          mainRoot: opted?.root ?? wtRoot,
          gitDir: opted?.gitDir ?? gitDir,
        };
      }
      if (st.isFile()) {
        const raw = readFileSync(dotGit, 'utf8').trim();
        const m = /^gitdir:\s*(.+)$/.exec(raw);
        if (m?.[1]) {
          const wtGitDir = normalizeComparePath(resolve(current, m[1].trim()));
          let commonGitDir = wtGitDir;
          if (wtGitDir) {
            try {
              const commonRaw = readFileSync(join(wtGitDir, 'commondir'), 'utf8').trim();
              if (commonRaw) {
                commonGitDir = normalizeComparePath(resolve(wtGitDir, commonRaw)) ?? wtGitDir;
              }
            } catch {
              // No commondir file; wtGitDir itself is the git dir.
            }
          }
          const wtRoot = normalizeComparePath(current) ?? current;
          const optedByGitDir = commonGitDir
            ? optedInRepos.find(
                (r) => (normalizeComparePath(r.gitDir) ?? r.gitDir) === commonGitDir,
              )
            : undefined;
          const inferredMain =
            optedByGitDir?.root ??
            (commonGitDir?.endsWith('/.git') ? dirname(commonGitDir) : wtRoot);
          return {
            worktreeRoot: wtRoot,
            mainRoot: inferredMain,
            ...(wtGitDir ? { gitDir: wtGitDir } : {}),
          };
        }
      }
    } catch {
      // Continue walking upward.
    }

    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }

  const normCandidate = normalizeComparePath(absStart) ?? absStart;
  let bestOpted: OptedInRepoRecord | undefined;
  for (const repo of optedInRepos) {
    const normRepo = normalizeComparePath(repo.root) ?? repo.root;
    if (normCandidate === normRepo || normCandidate.startsWith(`${normRepo}/`)) {
      if (
        !bestOpted ||
        normRepo.length > (normalizeComparePath(bestOpted.root) ?? bestOpted.root).length
      ) {
        bestOpted = repo;
      }
    }
  }
  if (bestOpted) {
    return {
      worktreeRoot: bestOpted.root,
      mainRoot: bestOpted.root,
      gitDir: bestOpted.gitDir,
    };
  }
  return undefined;
}

export function readHeadCommitSync(gitDir: string | undefined): string | undefined {
  if (!gitDir) return undefined;
  let headRaw: string;
  try {
    headRaw = readFileSync(join(gitDir, 'HEAD'), 'utf8').trim();
  } catch {
    return undefined;
  }
  if (HEX_OID_RE.test(headRaw)) return headRaw;
  const refMatch = /^ref:\s*(.+)$/.exec(headRaw);
  if (!refMatch?.[1]) return undefined;
  const refName = refMatch[1].trim();

  const searchDirs = [gitDir];
  try {
    const commonRaw = readFileSync(join(gitDir, 'commondir'), 'utf8').trim();
    if (commonRaw) searchDirs.push(resolve(gitDir, commonRaw));
  } catch {
    // Not a linked worktree gitdir.
  }

  for (const dir of searchDirs) {
    try {
      const refVal = readFileSync(join(dir, refName), 'utf8').trim();
      if (HEX_OID_RE.test(refVal)) return refVal;
    } catch {
      // Check packed-refs next.
    }
  }

  for (const dir of searchDirs) {
    try {
      const packed = readFileSync(join(dir, 'packed-refs'), 'utf8');
      for (const line of packed.split('\n')) {
        if (!line || line.startsWith('#') || line.startsWith('^')) continue;
        const [oid, name] = line.trim().split(/\s+/);
        if (name === refName && oid && HEX_OID_RE.test(oid)) return oid;
      }
    } catch {
      // No packed-refs.
    }
  }
  return undefined;
}

export function loadCachedProjectMapSync(
  home: string,
  repoRecord: OptedInRepoRecord,
  candidateCommits: ReadonlyArray<string | undefined>,
): { map: ProjectMap; commit: string } | undefined {
  const cache = new ProjectMapCache(home);
  const tried = new Set<string>();

  for (const commit of candidateCommits) {
    if (!commit || !HEX_OID_RE.test(commit) || tried.has(commit)) continue;
    tried.add(commit);
    const hit = cache.get(repoRecord, commit);
    if (hit) return { map: hit.map, commit };
  }

  const dir = cache.directoryFor(repoRecord);
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return undefined;
  }

  const ranked: Array<{ commit: string; mtimeMs: number }> = [];
  for (const name of entries) {
    const m = /^([0-9a-f]{40}|[0-9a-f]{64})-.+\.json$/.exec(name);
    if (!m?.[1] || tried.has(m[1])) continue;
    try {
      const st = statSync(join(dir, name));
      ranked.push({ commit: m[1], mtimeMs: st.mtimeMs });
    } catch {
      // File may have been evicted concurrently.
    }
  }
  ranked.sort((a, b) => b.mtimeMs - a.mtimeMs);

  for (const item of ranked) {
    const hit = cache.get(repoRecord, item.commit);
    if (hit) return { map: hit.map, commit: item.commit };
  }
  return undefined;
}

export function collectDirtyWorktreeCandidatesSync(
  worktreeRoot: string,
  baseMap: ProjectMap,
  priorityRelativePaths: ReadonlyArray<string>,
  scanDiskForDirtyFiles: boolean,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const pushRel = (rel: string | undefined) => {
    if (!rel || rel.startsWith('/') || rel.includes('..') || seen.has(rel)) return;
    seen.add(rel);
    out.push(rel);
  };

  for (const p of priorityRelativePaths) {
    pushRel(p.replace(/\\/g, '/').replace(/^(?:\.\/)+/, ''));
    if (out.length >= MAX_LOCAL_OVERLAY_CANDIDATES) return out;
  }

  if (!scanDiskForDirtyFiles) return out;

  const baseBytes = new Map<string, number | null>();
  for (const node of baseMap.nodes) {
    if (node.kind === 'file') {
      baseBytes.set(node.path, node.bytes);
    }
  }
  const commitMs = Date.parse(baseMap.repository.commitTime);
  const dirtyFound: string[] = [];
  const cleanSiblings: string[] = [];

  const queue: string[] = [''];
  const priorityDirs = new Set<string>();
  for (const rel of out) {
    const d = dirname(rel);
    if (d && d !== '.') priorityDirs.add(d);
  }
  for (const d of priorityDirs) {
    if (!queue.includes(d)) queue.unshift(d);
  }

  const visitedDirs = new Set<string>();
  let entriesVisited = 0;

  while (queue.length > 0 && entriesVisited < 200) {
    const relDir = queue.shift() ?? '';
    if (visitedDirs.has(relDir)) continue;
    visitedDirs.add(relDir);

    const fullDir = relDir ? join(worktreeRoot, relDir) : worktreeRoot;
    let names: string[];
    try {
      names = readdirSync(fullDir);
    } catch {
      continue;
    }

    for (const name of names) {
      if (entriesVisited >= 200) break;
      if (SKIP_SCAN_DIRS.has(name)) continue;
      entriesVisited += 1;
      const childRel = relDir ? `${relDir}/${name}` : name;
      const childFull = join(worktreeRoot, childRel);
      let st: ReturnType<typeof lstatSync>;
      try {
        st = lstatSync(childFull);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        queue.push(childRel);
        continue;
      }
      if (!st.isFile() || !SCANNABLE_SOURCE_RE.test(name)) continue;
      if (seen.has(childRel)) continue;

      const knownBytes = baseBytes.get(childRel);
      const isDirtyOrNew =
        knownBytes === undefined ||
        knownBytes !== st.size ||
        (Number.isFinite(commitMs) && st.mtimeMs >= commitMs - 2_000);
      if (isDirtyOrNew) {
        dirtyFound.push(childRel);
      } else if (priorityDirs.has(relDir)) {
        cleanSiblings.push(childRel);
      }
    }
  }

  for (const rel of dirtyFound) {
    pushRel(rel);
    if (out.length >= MAX_LOCAL_OVERLAY_CANDIDATES) return out;
  }
  for (const rel of cleanSiblings) {
    pushRel(rel);
    if (out.length >= MAX_LOCAL_OVERLAY_CANDIDATES) return out;
  }
  return out;
}

export interface PeerSessionRecord {
  summary: SessionSummary;
  state: RunState;
  status: SessionStatus;
  mainRoot: string | undefined;
  worktreeRoot: string | undefined;
  branch: string | undefined;
  filesByKey: Map<string, { rawPath: string; lastChangedAt: string; verifiedAfter: boolean }>;
}

export function resolveSessionEffectiveStatus(
  state: RunState,
  summary: SessionSummary | undefined,
  referenceNowMs: number,
): SessionStatus {
  if (summary?.status === 'working' || summary?.status === 'waiting') {
    return summary.status;
  }
  if (state.endedAt) return 'ended';
  return effectiveStatus(state, referenceNowMs);
}

export function inferSessionRoots(
  state: RunState,
  optedInRepos: readonly OptedInRepoRecord[],
): { mainRoot: string | undefined; worktreeRoot: string | undefined } {
  if (state.worktree?.root) {
    return {
      worktreeRoot: normalizeComparePath(state.worktree.root) ?? state.worktree.root,
      mainRoot: normalizeComparePath(state.worktree.mainRoot) ?? state.worktree.mainRoot,
    };
  }
  for (const f of Object.keys(state.fileLocations)) {
    const loc = ownEntry(state.fileLocations, f);
    if (loc?.root) {
      return {
        worktreeRoot: normalizeComparePath(loc.root) ?? loc.root,
        mainRoot: normalizeComparePath(loc.mainRoot ?? loc.root) ?? loc.mainRoot ?? loc.root,
      };
    }
  }
  const probe = state.repoRoot ?? state.cwd;
  if (probe) {
    const gitRoots = resolveGitRootsSync(probe, optedInRepos);
    if (gitRoots) {
      return {
        worktreeRoot: normalizeComparePath(gitRoots.worktreeRoot) ?? gitRoots.worktreeRoot,
        mainRoot: normalizeComparePath(gitRoots.mainRoot) ?? gitRoots.mainRoot,
      };
    }
    const norm = normalizeComparePath(probe) ?? probe;
    return {
      worktreeRoot: norm,
      mainRoot: state.repoRoot ? (normalizeComparePath(state.repoRoot) ?? state.repoRoot) : norm,
    };
  }
  return { mainRoot: undefined, worktreeRoot: undefined };
}

export function canonicalFileKey(
  rawPath: string,
  worktreeRoot: string | undefined,
  cwd: string | undefined,
): string {
  const abs = isAbsolute(rawPath) ? rawPath : cwd ? resolve(cwd, rawPath) : rawPath;
  if (worktreeRoot) {
    const rel = relativeToRoot(abs, worktreeRoot);
    if (rel) return rel;
  }
  return (normalizeComparePath(abs) ?? abs).replace(/\\/g, '/');
}

export function loadRepoPeerSessionsSync(
  home: string,
  targetMainRoot: string | undefined,
  options: { excludeSessionId?: string; limit?: number; includeCleanSessions?: boolean } = {},
): PeerSessionRecord[] {
  if (!targetMainRoot) return [];
  const paths = daemonPaths(home);
  if (!existsSync(paths.db)) return [];

  const normTargetMain = normalizeComparePath(targetMainRoot) ?? targetMainRoot;
  const optedInRepos = safeListOptedInRepositories(home);
  const limit = options.limit ?? 30;
  const store = new SqliteStore(paths.db, { readOnly: true });

  try {
    const summaries = store.listSessions(Math.max(limit * 3, 60));
    let maxTimestampMs = 0;
    for (const s of summaries) {
      const ts = s.lastEventAt ?? s.startedAt;
      if (ts) {
        const parsed = Date.parse(ts);
        if (Number.isFinite(parsed) && parsed > maxTimestampMs) maxTimestampMs = parsed;
      }
    }
    const nowMs = Date.now();
    const referenceNowMs =
      maxTimestampMs > 0 && nowMs - maxTimestampMs > WORKING_STALE_MS ? maxTimestampMs : nowMs;

    const matched: PeerSessionRecord[] = [];
    for (const summary of summaries) {
      if (matched.length >= limit) break;
      if (options.excludeSessionId && summary.id === options.excludeSessionId) continue;
      if (!options.includeCleanSessions && summary.counts.filesChanged === 0) continue;

      const sumMain = summary.worktree?.mainRoot
        ? (normalizeComparePath(summary.worktree.mainRoot) ?? summary.worktree.mainRoot)
        : undefined;
      const sumRepo = summary.repoRoot
        ? (normalizeComparePath(summary.repoRoot) ?? summary.repoRoot)
        : undefined;
      const sumWt = summary.worktree?.root
        ? (normalizeComparePath(summary.worktree.root) ?? summary.worktree.root)
        : undefined;
      const sumCwd = summary.cwd ? (normalizeComparePath(summary.cwd) ?? summary.cwd) : undefined;

      const summaryMatchesRepo =
        sumMain === normTargetMain ||
        sumRepo === normTargetMain ||
        (sumWt !== undefined && pathsMatchOrContain(normTargetMain, sumWt)) ||
        (sumRepo !== undefined && pathsMatchOrContain(normTargetMain, sumRepo)) ||
        (sumCwd !== undefined && pathsMatchOrContain(normTargetMain, sumCwd));

      if (!summaryMatchesRepo) continue;

      const state = rehydrateRunStateFromOpenStore(store, summary.id, summary);
      if (!state) continue;

      const roots = inferSessionRoots(state, optedInRepos);
      const effectiveMain = roots.mainRoot ?? sumMain ?? sumRepo ?? sumCwd;
      if (
        effectiveMain &&
        !pathsMatchOrContain(normTargetMain, effectiveMain) &&
        effectiveMain !== normTargetMain
      ) {
        continue;
      }

      const view = projectSession(state);
      const verifiedByPath = new Map<string, boolean>();
      for (const row of view.changes.files) {
        verifiedByPath.set(row.path, row.verifiedAfter);
      }

      const filesByKey = new Map<
        string,
        { rawPath: string; lastChangedAt: string; verifiedAfter: boolean }
      >();
      for (const f of Object.values(state.files)) {
        const loc = ownEntry(state.fileLocations, f.path);
        const key = loc?.path ?? canonicalFileKey(f.path, roots.worktreeRoot, state.cwd);
        filesByKey.set(key, {
          rawPath: f.path,
          lastChangedAt: f.lastChangedAt,
          verifiedAfter: verifiedByPath.get(f.path) ?? false,
        });
      }

      matched.push({
        summary,
        state,
        status: resolveSessionEffectiveStatus(state, summary, referenceNowMs),
        mainRoot: effectiveMain,
        worktreeRoot: roots.worktreeRoot,
        branch: state.worktree?.branch ?? state.gitBranch ?? state.git.branch,
        filesByKey,
      });
    }

    return matched;
  } finally {
    store.close();
  }
}

function buildAnchor(
  raw: RunState['git']['atStart'],
  fallbackRepository: string | undefined,
): RevisionAnchor | null {
  if (!raw?.root) return null;
  const root = normalizeComparePath(raw.root) ?? raw.root;
  if (!root.startsWith('/')) return null;
  const repository = fallbackRepository?.startsWith('/') ? fallbackRepository : root;
  const head = raw.head && HEX_OID_RE.test(raw.head) ? raw.head : null;
  let at = raw.at;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(at)) {
    const ms = Date.parse(at);
    at = Number.isFinite(ms) ? new Date(ms).toISOString() : new Date(0).toISOString();
  }
  return {
    root,
    repository,
    head,
    branch: raw.branch ?? null,
    at,
    provenance: 'observed',
  };
}

function dependentsForKeysInMap(map: ProjectMap | undefined, keys: Iterable<string>): Set<string> {
  const out = new Set<string>();
  if (!map) return out;
  const fileById = new Map<string, string>();
  for (const n of map.nodes) {
    if (n.kind === 'file' && n.role === null) {
      fileById.set(n.id, n.path);
    }
  }
  const targetIds = new Set<string>();
  for (const k of keys) {
    targetIds.add(fileNodeId(k));
  }
  for (const edge of map.edges) {
    if (!FILE_EDGE_SET.has(edge.kind)) continue;
    if (targetIds.has(edge.to)) {
      const callerPath = fileById.get(edge.from);
      if (callerPath && !targetIds.has(edge.from)) {
        out.add(callerPath);
      }
    }
  }
  return out;
}

export function resolveLocalSessionUnderstanding(
  home: string,
  state: RunState,
): LocalSessionUnderstanding {
  const optedInRepos = safeListOptedInRepositories(home);
  const roots = inferSessionRoots(state, optedInRepos);
  const peers = loadRepoPeerSessionsSync(home, roots.mainRoot, {
    excludeSessionId: state.sessionId,
    limit: 30,
  });

  const sortedFileStates = Object.values(state.files).sort(
    (a, b) => b.lastChangeSeq - a.lastChangeSeq || b.lastChangedAt.localeCompare(a.lastChangedAt),
  );

  const worktreeCandidatesByMain = new Map<string, { worktreeRoot: string; relPaths: string[] }>();

  const changedFiles: ChangedFile[] = sortedFileStates.map((f) => {
    const absPath = isAbsolute(f.path)
      ? f.path
      : state.cwd && isAbsolute(state.cwd)
        ? resolve(state.cwd, f.path)
        : f.path;
    const explicitLoc = ownEntry(state.fileLocations, f.path);
    let location: ObservedLocation | null | undefined;
    if (explicitLoc !== undefined) {
      location = explicitLoc;
    } else if (absPath.startsWith('/')) {
      const resolvedRoots =
        resolveGitRootsSync(absPath, optedInRepos) ??
        (roots.worktreeRoot && roots.mainRoot
          ? { worktreeRoot: roots.worktreeRoot, mainRoot: roots.mainRoot }
          : undefined);
      if (resolvedRoots) {
        const rel = relativeToRoot(absPath, resolvedRoots.worktreeRoot);
        if (rel) {
          location = {
            root: resolvedRoots.worktreeRoot,
            path: rel,
            ...(resolvedRoots.mainRoot !== resolvedRoots.worktreeRoot
              ? { mainRoot: resolvedRoots.mainRoot }
              : {}),
          };
        }
      }
    }

    if (location) {
      const mainKey = location.mainRoot ?? location.root;
      const bucket = worktreeCandidatesByMain.get(mainKey) ?? {
        worktreeRoot: location.root,
        relPaths: [],
      };
      if (!bucket.relPaths.includes(location.path)) {
        bucket.relPaths.push(location.path);
      }
      worktreeCandidatesByMain.set(mainKey, bucket);
    }

    const changeKinds = f.kinds.filter(
      (k): k is FileChangeKindInput =>
        k === 'add' || k === 'update' || k === 'delete' || k === 'move',
    );

    return {
      path: absPath,
      location,
      ...(changeKinds.length > 0 ? { changeKinds } : {}),
      ...(f.lastHunks && f.lastHunks.length > 0 ? { hunks: f.lastHunks } : {}),
    };
  });

  // Also include same-worktree peer-edited files in the overlay candidate list so cross-session
  // uncommitted caller edges in the same working tree are reflected.
  for (const peer of peers) {
    if (!peer.mainRoot || !peer.worktreeRoot) continue;
    const bucket = worktreeCandidatesByMain.get(peer.mainRoot);
    if (
      bucket &&
      normalizeComparePath(bucket.worktreeRoot) === normalizeComparePath(peer.worktreeRoot)
    ) {
      for (const rel of peer.filesByKey.keys()) {
        if (!rel.startsWith('/') && !bucket.relPaths.includes(rel)) {
          bucket.relPaths.push(rel);
        }
      }
    }
  }

  const repoResolutions = new Map<string, RepositoryResolution>();
  const overlaidMapsByMain = new Map<string, ProjectMap>();
  const repoList = repositoriesOf(changedFiles);
  if (roots.mainRoot?.startsWith('/') && !repoList.includes(roots.mainRoot)) {
    repoList.push(roots.mainRoot);
  }

  const mapsService = optedInRepos.length > 0 ? new DaemonProjectMapService({ home }) : undefined;

  for (const repoRoot of repoList) {
    const normRepo = normalizeComparePath(repoRoot) ?? repoRoot;
    const opted = optedInRepos.find(
      (r) => (normalizeComparePath(r.root) ?? r.root) === normRepo || r.root === repoRoot,
    );
    if (!opted || !mapsService) {
      repoResolutions.set(repoRoot, { status: 'not-opted-in' });
      continue;
    }

    const headCommit = readHeadCommitSync(opted.gitDir);
    const cached = loadCachedProjectMapSync(home, opted, [
      headCommit,
      state.git.atTurnEnd?.head,
      state.git.head,
      state.git.atStart?.head,
    ]);
    if (!cached) {
      repoResolutions.set(repoRoot, {
        status: 'map-unavailable',
        commit: headCommit ?? null,
        chosen: headCommit ? 'latest-turn-end' : null,
        unavailable: 'busy',
      });
      continue;
    }

    const bucket = worktreeCandidatesByMain.get(repoRoot) ??
      worktreeCandidatesByMain.get(opted.root) ?? {
        worktreeRoot: roots.worktreeRoot ?? opted.root,
        relPaths: [],
      };
    const candidatePaths = collectDirtyWorktreeCandidatesSync(
      bucket.worktreeRoot,
      cached.map,
      bucket.relPaths,
      true,
    );
    const overlaid =
      candidatePaths.length > 0
        ? mapsService.overlayWorkingTree(cached.map, {
            worktreeRoot: bucket.worktreeRoot,
            mainRoot: opted.root,
            candidatePaths,
          })
        : cached.map;

    overlaidMapsByMain.set(normRepo, overlaid);
    repoResolutions.set(repoRoot, {
      status: 'mapped',
      commit: cached.commit,
      chosen: 'latest-turn-end',
      map: overlaid,
    });
  }

  const anchors: SessionAnchors = {
    atStart: buildAnchor(state.git.atStart, roots.mainRoot),
    atLatestTurnEnd: buildAnchor(state.git.atTurnEnd, roots.mainRoot),
  };

  const executionLinks = linkExecution({
    sessionId: state.sessionId,
    generatedAt: new Date().toISOString(),
    anchors,
    files: changedFiles,
    repositories: repoResolutions,
  });

  // Compute cross-session overlaps, concurrent collisions, and superseding sessions.
  const myFilesByKey = new Map<string, { rawPath: string; lastChangedAt: string }>();
  for (const f of sortedFileStates) {
    const loc = ownEntry(state.fileLocations, f.path);
    const key = loc?.path ?? canonicalFileKey(f.path, roots.worktreeRoot, state.cwd);
    myFilesByKey.set(key, { rawPath: f.path, lastChangedAt: f.lastChangedAt });
  }

  const primaryMap = roots.mainRoot
    ? overlaidMapsByMain.get(normalizeComparePath(roots.mainRoot) ?? roots.mainRoot)
    : undefined;
  const myDependents = dependentsForKeysInMap(primaryMap, myFilesByKey.keys());

  const myStartMs = state.startedAt ? Date.parse(state.startedAt) : Number.NaN;
  const myEndMs =
    (state.endedAt ?? state.lastEventAt)
      ? Date.parse((state.endedAt ?? state.lastEventAt) as string)
      : Number.NaN;
  const myIsActive = !state.endedAt && (state.status === 'working' || state.status === 'waiting');

  const crossLaneOverlaps: CrossLaneOverlap[] = [];
  const concurrentCollisions: ConcurrentCollisionRef[] = [];
  const supersedingSessions: SupersedingSessionRef[] = [];

  for (const peer of peers) {
    const sharedFiles: string[] = [];
    let myLatestSharedAt = '';
    let peerLatestSharedAt = '';
    let allPeerSharedVerified = true;

    for (const [key, mine] of myFilesByKey) {
      const theirs = peer.filesByKey.get(key);
      if (!theirs) continue;
      sharedFiles.push(key);
      if (mine.lastChangedAt > myLatestSharedAt) myLatestSharedAt = mine.lastChangedAt;
      if (theirs.lastChangedAt > peerLatestSharedAt) peerLatestSharedAt = theirs.lastChangedAt;
      if (!theirs.verifiedAfter) allPeerSharedVerified = false;
    }

    const peerDependents = dependentsForKeysInMap(primaryMap, peer.filesByKey.keys());
    const sharedDependents: string[] = [];
    for (const dep of myDependents) {
      if (peerDependents.has(dep) || peer.filesByKey.has(dep)) {
        sharedDependents.push(dep);
      }
    }

    if (sharedFiles.length === 0 && sharedDependents.length === 0) continue;

    const sameWorktree = Boolean(
      roots.worktreeRoot &&
        peer.worktreeRoot &&
        (normalizeComparePath(roots.worktreeRoot) ?? roots.worktreeRoot) ===
          (normalizeComparePath(peer.worktreeRoot) ?? peer.worktreeRoot),
    );

    crossLaneOverlaps.push({
      sessionId: peer.summary.id,
      ...(peer.summary.title ? { sessionTitle: peer.summary.title } : {}),
      status: peer.status,
      sameWorktree,
      ...(peer.worktreeRoot ? { worktreeRoot: peer.worktreeRoot } : {}),
      ...(peer.state.worktree?.name ? { worktreeName: peer.state.worktree.name } : {}),
      ...(peer.branch ? { branch: peer.branch } : {}),
      sharedFiles,
      sharedDependents,
    });

    const peerStartMs = peer.state.startedAt ? Date.parse(peer.state.startedAt) : Number.NaN;
    const peerEndMs =
      (peer.state.endedAt ?? peer.state.lastEventAt)
        ? Date.parse((peer.state.endedAt ?? peer.state.lastEventAt) as string)
        : Number.NaN;
    const peerIsActive = peer.status === 'working' || peer.status === 'waiting';
    const windowsOverlap =
      Number.isFinite(myStartMs) &&
      Number.isFinite(myEndMs) &&
      Number.isFinite(peerStartMs) &&
      Number.isFinite(peerEndMs) &&
      myStartMs <= peerEndMs &&
      peerStartMs <= myEndMs;

    if (peerIsActive || myIsActive || windowsOverlap) {
      concurrentCollisions.push({
        sessionId: peer.summary.id,
        ...(peer.summary.title ? { sessionTitle: peer.summary.title } : {}),
        status: peer.status,
        sameWorktree,
        ...(peer.worktreeRoot ? { worktreeRoot: peer.worktreeRoot } : {}),
        ...(peer.state.worktree?.name ? { worktreeName: peer.state.worktree.name } : {}),
        ...(peer.branch ? { branch: peer.branch } : {}),
        sharedFiles,
        sharedDependents,
      });
    }

    if (sharedFiles.length > 0 && peerLatestSharedAt > myLatestSharedAt && !peerIsActive) {
      supersedingSessions.push({
        sessionId: peer.summary.id,
        ...(peer.summary.title ? { sessionTitle: peer.summary.title } : {}),
        status: peer.status,
        sharedFiles,
        verifiedAfter: allPeerSharedVerified,
        latestChangeAt: peerLatestSharedAt,
      });
    }
  }

  const optedForMain = roots.mainRoot
    ? optedInRepos.find(
        (r) =>
          (normalizeComparePath(r.root) ?? r.root) ===
          (normalizeComparePath(roots.mainRoot) ?? roots.mainRoot),
      )
    : undefined;
  const currentHead = optedForMain ? readHeadCommitSync(optedForMain.gitDir) : undefined;
  const anchoredHead = state.git.atTurnEnd?.head ?? state.git.head ?? state.git.atStart?.head;

  let freshness: SessionFreshness;
  if (concurrentCollisions.length > 0) {
    const sameWtCount = concurrentCollisions.filter((c) => c.sameWorktree).length;
    freshness = {
      state: 'concurrent-collision',
      epistemic: 'observed',
      summary:
        sameWtCount > 0
          ? `${concurrentCollisions.length} concurrent peer ${concurrentCollisions.length === 1 ? 'session collides' : 'sessions collide'} in the same working tree.`
          : `${concurrentCollisions.length} concurrent peer ${concurrentCollisions.length === 1 ? 'session overlaps' : 'sessions overlap'} across worktrees.`,
      ...(anchoredHead ? { anchoredHead } : {}),
      ...(currentHead ? { currentHead } : {}),
      concurrentCollisions,
      ...(supersedingSessions.length > 0 ? { supersedingSessions } : {}),
    };
  } else if (supersedingSessions.length > 0) {
    freshness = {
      state: 'superseded-by-session',
      epistemic: 'observed',
      summary: `Edited files were later modified by ${supersedingSessions.length} newer ${supersedingSessions.length === 1 ? 'session' : 'sessions'}.`,
      ...(anchoredHead ? { anchoredHead } : {}),
      ...(currentHead ? { currentHead } : {}),
      supersedingSessions,
    };
  } else if (anchoredHead && currentHead && anchoredHead !== currentHead) {
    freshness = {
      state: 'head-drifted',
      epistemic: 'observed',
      summary: `Repository HEAD moved from ${anchoredHead.slice(0, 7)} to ${currentHead.slice(0, 7)}.`,
      anchoredHead,
      currentHead,
    };
  } else if (sortedFileStates.length > 0 && state.git.commits.length === 0) {
    freshness = {
      state: 'uncommitted',
      epistemic: 'observed',
      summary: `${sortedFileStates.length} modified ${sortedFileStates.length === 1 ? 'file remains' : 'files remain'} uncommitted.`,
      ...(anchoredHead ? { anchoredHead } : {}),
      ...(currentHead ? { currentHead } : {}),
    };
  } else {
    freshness = {
      state: 'current',
      epistemic: 'observed',
      summary: 'Session state is current with no peer collisions.',
      ...(anchoredHead ? { anchoredHead } : {}),
      ...(currentHead ? { currentHead } : {}),
    };
  }

  const links: CanvasLinksInput = {
    repositories: executionLinks.repositories,
    files: executionLinks.files,
    modules: executionLinks.modules,
    ...(crossLaneOverlaps.length > 0 ? { crossLaneOverlaps } : {}),
    freshness,
  };

  return {
    links,
    executionLinks,
    freshness,
    crossLaneOverlaps,
    concurrentCollisions,
    supersedingSessions,
  };
}

export function evaluateSessionDriftFromState(
  state: RunState,
  options: { since?: string; links?: CanvasLinksInput } = {},
): CheckSessionResult {
  const view = projectSession(state);
  const scope = parseSinceScope(options.since, view.turns.length);
  const delta = computeSessionDelta(view, scope, options.links);
  const unverifiedFiles = view.changes.files.filter((f) => !f.verifiedAfter).map((f) => f.path);
  const intents: SteeringIntent[] = unverifiedFiles.slice(0, 6).map((targetPath, idx) => ({
    id: `auto-verify-${idx + 1}`,
    action: 'verify-first',
    targetPath,
    epistemic: 'planned',
  }));
  const baseSteeringBrief = compileSteeringBrief(view, intents, {
    sessionId: state.sessionId,
    links: options.links,
    delta,
  });

  const grounding = view.grounding;
  const freshness = options.links?.freshness;
  const concurrentCollisions = freshness?.concurrentCollisions;
  const supersedingSessions = freshness?.supersedingSessions;

  const extraLines: string[] = [];
  const contradictedClaims = grounding.claims.filter((c) => c.grounding === 'contradicted');
  const announcedOnlyPlans = grounding.planItems.filter((p) => p.grounding === 'announced-only');
  const announcedOnlyClaims = grounding.claims.filter((c) => c.grounding === 'announced-only');

  if (
    contradictedClaims.length > 0 ||
    announcedOnlyPlans.length > 0 ||
    announcedOnlyClaims.length > 0
  ) {
    extraLines.push('', '### 4. Claim & Plan Grounding Discrepancies (`inferred`)');
    for (const c of contradictedClaims.slice(0, 4)) {
      extraLines.push(`- **[CONTRADICTED]** "${c.text}"${c.reason ? ` (${c.reason})` : ''}`);
    }
    for (const p of announcedOnlyPlans.slice(0, 4)) {
      extraLines.push(`- **[ANNOUNCED-ONLY PLAN]** "${p.text}"${p.reason ? ` (${p.reason})` : ''}`);
    }
    for (const c of announcedOnlyClaims.slice(0, 4)) {
      extraLines.push(
        `- **[ANNOUNCED-ONLY CLAIM]** "${c.text}"${c.reason ? ` (${c.reason})` : ''}`,
      );
    }
  }

  if (concurrentCollisions && concurrentCollisions.length > 0) {
    extraLines.push('', '### 5. Concurrent Multi-Agent Collisions (`observed`)');
    for (const col of concurrentCollisions.slice(0, 4)) {
      const scopeTag = col.sameWorktree ? 'same-worktree' : 'cross-worktree';
      const filesLabel =
        col.sharedFiles.length > 0
          ? col.sharedFiles.map((f) => `\`${f}\``).join(', ')
          : col.sharedDependents.map((d) => `\`${d}\` (dependent)`).join(', ');
      extraLines.push(
        `- **[COLLISION: ${scopeTag}]** Peer session \`${col.sessionId}\` overlaps on ${filesLabel}.`,
      );
    }
  }

  const steeringBrief: CompiledSteeringBrief =
    extraLines.length > 0
      ? {
          ...baseSteeringBrief,
          markdown: `${baseSteeringBrief.markdown}\n${extraLines.join('\n')}`,
        }
      : baseSteeringBrief;

  const unverifiedDependents = delta.blastRadiusDelta.unverifiedDependentsAfter;
  const hasDrift =
    delta.counts.invalidated > 0 ||
    delta.counts.regressed > 0 ||
    delta.counts.blastExpanded > 0 ||
    unverifiedDependents > 0 ||
    unverifiedFiles.length > 0 ||
    grounding.counts.contradicted > 0 ||
    grounding.counts.announcedOnly > 0;

  return {
    sessionId: state.sessionId,
    since: options.since ?? 'last-pass',
    hasDrift,
    counts: delta.counts,
    unverifiedFiles,
    unverifiedDependents,
    grounding,
    ...(freshness ? { freshness } : {}),
    ...(concurrentCollisions && concurrentCollisions.length > 0 ? { concurrentCollisions } : {}),
    ...(supersedingSessions && supersedingSessions.length > 0 ? { supersedingSessions } : {}),
    delta,
    steeringBrief,
  };
}

export async function runCheckSessionCommand(
  arg: string | undefined,
  argv: readonly string[],
  options: { home?: string; json?: boolean; cwd?: string } = {},
  io: CheckSessionIo = {
    out: (t) => process.stdout.write(t),
    err: (t) => process.stderr.write(t),
  },
): Promise<number> {
  if (arg === 'help' || arg === '--help' || arg === '-h' || argv.includes('--help')) {
    io.out(CHECK_SESSION_HELP);
    return 0;
  }

  const home = options.home ?? salidiumHome;
  const cwd = options.cwd ?? process.cwd();
  const jsonOutput = options.json ?? argv.includes('--json');
  const failOnDrift = argv.includes('--fail-on-drift');
  const sinceArg =
    argv.find((a) => a.startsWith('--since='))?.slice('--since='.length) ?? 'last-pass';
  const requestedId = arg && !arg.startsWith('--') ? arg : undefined;

  // Fast path: evaluate directly from SQLite store in <10ms if present.
  let state = loadRunStateFromStore(home, requestedId, { cwd });

  // Fallback to live daemon snapshot if not yet flushed to SQLite.
  if (!state) {
    const d = readDaemonJson(home);
    const presence = await presenceOf(d);
    if (d && presence === 'reachable') {
      try {
        let sessionId = requestedId;
        if (!sessionId) {
          const listRes = await fetch(`http://127.0.0.1:${d.port}/api/sessions`, {
            headers: { Authorization: `Bearer ${d.token}` },
          });
          if (listRes.ok) {
            const rawList = (await listRes.json()) as unknown;
            const list = Array.isArray(rawList)
              ? (rawList as Array<{
                  id: string;
                  cwd?: string;
                  repoRoot?: string;
                  worktree?: { root?: string };
                  internal?: boolean;
                }>)
              : [];
            sessionId = selectSessionForCwd(list, cwd)?.id;
          }
        } else {
          const wantedId = sessionId;
          const listRes = await fetch(`http://127.0.0.1:${d.port}/api/sessions`, {
            headers: { Authorization: `Bearer ${d.token}` },
          });
          if (listRes.ok) {
            const rawList = (await listRes.json()) as unknown;
            if (Array.isArray(rawList)) {
              const matched = (rawList as Array<{ id: string }>).find(
                (s) => s.id === wantedId || s.id.endsWith(wantedId),
              );
              if (matched) sessionId = matched.id;
            }
          }
        }
        if (sessionId) {
          const stateRes = await fetch(
            `http://127.0.0.1:${d.port}/api/sessions/${encodeURIComponent(sessionId)}/state`,
            { headers: { Authorization: `Bearer ${d.token}` } },
          );
          if (stateRes.ok) {
            const rawPayload = (await stateRes.json()) as unknown;
            const rawState = (
              rawPayload && typeof rawPayload === 'object' && 'state' in rawPayload
                ? (rawPayload as { state: unknown }).state
                : rawPayload
            ) as RunState;
            state = reviveState(rawState);
          }
        }
      } catch {
        // Ignore network errors and report missing session below.
      }
    }
  }

  if (!state) {
    io.err(
      requestedId
        ? `Session not found: ${requestedId}\n`
        : 'No recorded sessions found in Salidium store.\n',
    );
    return 1;
  }

  const understanding = resolveLocalSessionUnderstanding(home, state);
  const view = projectSession(state);
  composeCanvasBrief(view, { links: understanding.links });

  const result = evaluateSessionDriftFromState(state, {
    since: sinceArg,
    links: understanding.links,
  });

  if (jsonOutput) {
    io.out(`${JSON.stringify(result, null, 2)}\n`);
    return failOnDrift && result.hasDrift ? 2 : 0;
  }

  if (result.hasDrift) {
    io.out(`${result.steeringBrief.markdown}\n`);
    return failOnDrift ? 2 : 0;
  }

  io.out(
    `Session ${result.sessionId} is epistemically clean (${result.delta.label}: 0 invalidated, 0 regressed, 0 unverified edited files).\n`,
  );
  return 0;
}
