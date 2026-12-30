import { createHash } from 'node:crypto';
import {
  type Dirent,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import {
  applyEvent,
  type CanvasLinksInput,
  type CompiledSteeringBrief,
  compileSteeringBrief,
  computeSessionDelta,
  createInitialState,
  effectiveStatus,
  isUnchecked,
  openFailures,
  ownEntry,
  projectSession,
  REDUCER_VERSION,
  type RunState,
  reviveState,
  type SessionDeltaScope,
  type SessionDeltaSummary,
  type SessionView,
  type SteeringIntent,
} from '@salidium/core';
import {
  computeCrossLaneOverlaps,
  computeSessionFreshness,
  DaemonProjectMapService,
  daemonPaths,
  listOptedInRepositories,
  ProjectMapCache,
  readDaemonJson,
  SqliteStore,
  storedPage,
} from '@salidium/daemon';
import { newFilesBelow } from '@salidium/engine';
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
  SessionPage,
  SessionStatus,
  SessionSummary,
  SupersedingSessionRef,
} from '@salidium/protocol';
import { askDaemon } from '../daemonAnswer.ts';
import { daemonPage } from '../daemonPage.ts';
import {
  findStoredSession,
  pickSession,
  type SessionRow,
  sessionNotPicked,
  sessionSearchQuery,
} from '../showSession.ts';
import { checkText, collisionLines, driftReasons, failedCheck } from './checkText.ts';
import { wrongGateFlag } from './gateFlags.ts';
import { isTimeout, NOT_IN_TIME, presenceSoon, salidiumHome, silentDaemon } from './shared.ts';

export const CHECK_SESSION_HELP = `Usage:
  salidium check-session [SESSION_ID] [--since=last-pass|prev-turn|baseline|<seq>] [--fail-on-drift] [--json]
  salidium check [SESSION_ID] [--since=last-pass] [--fail-on-drift] [--json]

Prints what is recorded of the newest session of this folder, in the sentences of its page, and then
the reasons for the exit code:
  - Checks that failed and have not passed since
  - Files not covered by a full test run, type check or build that passed after the last change, or a
    check failed later
  - Unchanged files that import such a file (needs a project map), or with another --since any file
    that changed in that time
Below them it names other sessions at work right now on the same files, and says when it did not read
every changed file for its imports.
SESSION_ID is the id, its start or end, or words of its name, repository or path.
With --fail-on-drift it exits with 2 when there is a reason. With --json it prints all fields, and
among them a brief for the agent.
`;

export interface CheckSessionResult {
  sessionId: string;
  since: string;
  hasDrift: boolean;
  /** For scripts that read it. The text does not repeat it. */
  verdict: SessionView['verdict'];
  /** Checks that failed and have not passed since, newest first. */
  openFailures: string[];
  counts: SessionDeltaSummary['counts'];
  unverifiedFiles: string[];
  unverifiedDependents: number;
  grounding: SessionGroundingSummary;
  freshness?: SessionFreshness;
  concurrentCollisions?: ConcurrentCollisionRef[];
  supersedingSessions?: SupersedingSessionRef[];
  /** Others at work in this project that may belong to `concurrentCollisions`. */
  unreadSessions?: UnreadSessions;
  /** Why files that import a changed one may be missing in this answer. */
  missing?: readonly string[];
  delta: SessionDeltaSummary;
  steeringBrief: CompiledSteeringBrief;
}

/** Sessions with a damaged entry. An answer without them would read as if there were nobody. */
export interface UnreadSessions {
  sessionIds: string[];
  note: string;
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
  unread: UnreadSessions | undefined;
  /** What of the folder was not looked at for the files that import a changed one. */
  missing: string[];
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
/** Never code of the project itself. */
const NEVER_SCAN_DIRS = new Set(['.git', 'node_modules']);
const MAX_LOCAL_OVERLAY_CANDIDATES = 64;
const MAX_SCANNED_ENTRIES = 20_000;
/** Folders and links that git is asked about in one call. */
const MAX_DOUBTFUL = 1_000;
/** Files compared with the commit by their content, before only their size and time are. */
const MAX_HASHED_BYTES = 64 * 1024 * 1024;
/** The newest sessions looked through for one of this folder. */
const SESSIONS_READ = 1000;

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
    worktree?: { root?: string; mainRoot?: string };
    internal?: boolean;
  },
>(summaries: readonly T[], cwd?: string): T | undefined {
  const visible = summaries.filter((s) => !s.internal);
  const target = normalizeComparePath(cwd ?? process.cwd());
  if (!target) return undefined;
  // Another project's session is never the answer: its files and words would go to this one's agent.
  const here = resolveGitRootsSync(target, []);
  const inWorktree = visible.find((s) => {
    const folders = [s.cwd, s.worktree?.root].map(normalizeComparePath);
    return folders.some((folder) => {
      if (folder === undefined) return false;
      if (folder === target) return true;
      if (here)
        return (
          isInFolder(folder, here.worktreeRoot) &&
          (resolveGitRootsSync(folder, [])?.worktreeRoot ?? here.worktreeRoot) === here.worktreeRoot
        );
      return folder !== '/' && isInFolder(target, folder);
    });
  });
  if (inWorktree) return inWorktree;
  return visible.find((s) => {
    const repo = normalizeComparePath(s.worktree?.mainRoot ?? s.repoRoot);
    if (repo === undefined || repo === '/') return false;
    return here ? repo === here.mainRoot || repo === here.worktreeRoot : isInFolder(target, repo);
  });
}

function isInFolder(path: string, folder: string): boolean {
  return path === folder || path.startsWith(`${folder}/`);
}

function isValidSinceValue(raw: string): boolean {
  const val = raw.trim();
  if (!val) return false;
  if (
    val === 'last-pass' ||
    val === 'since-last-pass' ||
    val === 'prev-turn' ||
    val === 'last-turn' ||
    val === 'baseline'
  ) {
    return true;
  }
  return /^\d+$/.test(val) && Number.isSafeInteger(Number(val));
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
  if (/^\d+$/.test(val)) {
    const num = Number(val);
    if (Number.isSafeInteger(num) && num >= 0) {
      return { kind: 'since-seq', sinceSeq: num, label: `since seq ${num}` };
    }
  }
  throw new Error(
    `Invalid --since value "${raw}": expected last-pass, prev-turn, last-turn, baseline, or a non-negative sequence number.`,
  );
}

export function rehydrateRunStateFromOpenStore(
  store: SqliteStore,
  targetId: string,
  summaryHint?: SessionSummary,
): RunState | undefined {
  const checkpoint = store.latestCheckpoint(targetId, REDUCER_VERSION);
  let state: RunState;
  let afterSeq = -1;
  if (checkpoint) {
    state = reviveState(checkpoint.state);
    afterSeq = checkpoint.seq;
  } else {
    const summary = summaryHint ?? store.getSession(targetId);
    state = createInitialState({
      sessionId: targetId,
      provider: summary?.provider ?? 'claude-code',
      providerSessionId: summary?.providerSessionId ?? targetId,
      cwd: summary?.cwd,
    });
  }
  const events = store.eventsAfter(targetId, afterSeq);
  if (!checkpoint && events.length === 0) return undefined;
  for (const ev of events) {
    applyEvent(state, ev);
  }
  return state;
}

/** The text a person or an agent gave fits more than one session. The message names them. */
export class SeveralSessionsError extends Error {
  readonly sessions: readonly SessionRow[];

  constructor(wanted: string, sessions: readonly SessionRow[]) {
    super(sessionNotPicked(wanted, { kind: 'several', sessions }).trimEnd());
    this.sessions = sessions;
  }
}

function readStore<T>(home: string, read: (store: SqliteStore) => T): T | undefined {
  const { db } = daemonPaths(home);
  if (!existsSync(db)) return undefined;
  const store = new SqliteStore(db, { readOnly: true });
  try {
    return read(store);
  } finally {
    store.close();
  }
}

/** `idOnly` keeps the words of a name or a path from finding a session. */
type Wanted = { cwd?: string; idOnly?: boolean };

/** The stored session that was asked for. Without an id it is the newest one of the folder. */
export const findSessionId = (
  home: string,
  requestedId?: string,
  { cwd, idOnly }: Wanted = {},
): string | undefined =>
  readStore(home, (store) => {
    if (!requestedId) return selectSessionForCwd(store.listSessions(SESSIONS_READ), cwd)?.id;
    const pick = findStoredSession(store, requestedId);
    if (pick.kind === 'none' || (idOnly && pick.by === 'words')) return undefined;
    if (pick.kind === 'several') throw new SeveralSessionsError(requestedId, pick.sessions);
    return pick.session.id;
  });

/**
 * The sessions that ran in a folder above this repository. Such a folder holds other repositories too,
 * so what a session there was about is told by its files.
 */
export const sessionsAbove = (home: string, folder: string): SessionSummary[] =>
  readStore(home, (store) => {
    const root = resolveGitRootsSync(folder, [])?.mainRoot ?? normalizeComparePath(folder);
    if (!root) return [];
    return store.listSessions(SESSIONS_READ).filter((row) => {
      const at = normalizeComparePath(row.worktree?.root ?? row.repoRoot ?? row.cwd);
      return at !== undefined && at !== root && isInFolder(root, at);
    });
  }) ?? [];

export const loadRunState = (home: string, id: string): RunState | undefined =>
  readStore(home, (store) => rehydrateRunStateFromOpenStore(store, id));

/**
 * A stored session for an answer in words: its state, and the page that was made of the same state.
 * When an old entry is damaged there is no page. The state needs only the newest checkpoint and the
 * entries after it, so the reasons are still found.
 */
export async function stateAndPage(
  home: string,
  id: string,
): Promise<{ state: RunState; page?: SessionPage } | undefined> {
  const read = await storedPage(home, id).catch(() => undefined);
  if (read) return read;
  const state = loadRunState(home, id);
  return state && { state };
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

/** A linked worktree has a file named .git that says where its own settings are. */
function isSparseCheckout(worktreeRoot: string): boolean {
  let gitDir = join(worktreeRoot, '.git');
  try {
    if (lstatSync(gitDir).isFile()) {
      const named = /^gitdir: (.+)$/m.exec(readFileSync(gitDir, 'utf8'))?.[1];
      if (named) gitDir = resolve(worktreeRoot, named);
    }
  } catch {
    return false;
  }
  return existsSync(join(gitDir, 'info', 'sparse-checkout'));
}

/** Also through a link. */
function isFolder(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Git's name for these bytes, to tell a file that was only written again from one that changed. */
function isBlob(path: string, oid: string, size: number): boolean {
  try {
    return (
      createHash(oid.length === 64 ? 'sha256' : 'sha1')
        .update(`blob ${size}\0`)
        .update(readFileSync(path))
        .digest('hex') === oid
    );
  } catch {
    return false;
  }
}

/** So many names stand in one sentence. The rest is counted. */
const NAMES_LEFT = 5;

/**
 * The map of a commit with the files of the folder as they are now. `left` says in words what was not
 * looked at, for an answer that would otherwise claim to know every user of a file.
 */
export function mapOfFolderSync(
  maps: Pick<DaemonProjectMapService, 'overlayWorkingTree'>,
  map: ProjectMap,
  { worktreeRoot, mainRoot }: { worktreeRoot: string; mainRoot: string },
  priorityRelativePaths: ReadonlyArray<string>,
): { map: ProjectMap; left: string[] } {
  const dirty = collectDirtyWorktreeCandidatesSync(worktreeRoot, map, priorityRelativePaths);
  if (dirty.paths.length === 0) return { map, left: dirty.left };
  const refused: string[] = [];
  const overlaid = maps.overlayWorkingTree(map, {
    worktreeRoot,
    mainRoot,
    candidatePaths: dirty.paths,
    // The map of the commit already says what it did not read of a file that has not changed.
    onNotRead: (path) => {
      if (dirty.changed.has(path)) refused.push(path);
    },
  });
  if (refused.length === 0) return { map: overlaid, left: dirty.left };
  const names = refused.slice(0, NAMES_LEFT).join(', ');
  const more = refused.length > NAMES_LEFT ? ` and ${refused.length - NAMES_LEFT} more` : '';
  return {
    map: overlaid,
    left: [
      `${refused.length} changed ${refused.length === 1 ? 'file' : 'files'} could not be read: ${names}${more}.`,
      ...dirty.left,
    ],
  };
}

/**
 * The files whose links differ from the commit of the map: what changed, is new or is gone, and what
 * imports a file that is gone.
 */
function collectDirtyWorktreeCandidatesSync(
  worktreeRoot: string,
  baseMap: ProjectMap,
  priorityRelativePaths: ReadonlyArray<string>,
): { paths: string[]; changed: ReadonlySet<string>; left: string[] } {
  const paths = new Set<string>();
  const usable = (rel: string) => !!rel && !rel.startsWith('/') && !rel.split('/').includes('..');
  for (const p of priorityRelativePaths) {
    const rel = p.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
    if (usable(rel) && paths.size < MAX_LOCAL_OVERLAY_CANDIDATES) paths.add(rel);
  }
  const priorityDirs = new Set([...paths].map((rel) => dirname(rel)));

  const known = new Set<string>();
  const links = new Set<string>();
  const changed: string[] = [];
  const beside: string[] = [];
  const gone = new Set<string>();
  const commitMs = Date.parse(baseMap.repository.commitTime);
  let hashBytes = MAX_HASHED_BYTES;
  // In a sparse checkout a tracked file that is not there was not deleted.
  const sparse = isSparseCheckout(worktreeRoot);
  for (const node of baseMap.nodes) {
    if (node.kind !== 'file') continue;
    if (node.entry === 'symlink') {
      links.add(node.path);
      continue;
    }
    known.add(node.path);
    if (!SCANNABLE_SOURCE_RE.test(node.path)) continue;
    const full = join(worktreeRoot, node.path);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(full);
    } catch {
      if (sparse) continue;
      gone.add(node.id);
      changed.push(node.path);
      continue;
    }
    if (!st.isFile()) {
      changed.push(node.path);
      continue;
    }
    const written = !Number.isFinite(commitMs) || st.mtimeMs >= commitMs - 2_000;
    let same = node.bytes === st.size && !written;
    // A fresh clone writes every file after the commit, so its time alone says nothing.
    if (node.bytes === st.size && hashBytes >= st.size) {
      hashBytes -= st.size;
      same = isBlob(full, node.blob, st.size);
    }
    if (!same) changed.push(node.path);
    else if (priorityDirs.has(dirname(node.path))) beside.push(node.path);
  }
  const importers = baseMap.edges.flatMap((edge) =>
    gone.has(edge.to) && FILE_EDGE_SET.has(edge.kind) && edge.from.startsWith('file:')
      ? [edge.from.slice('file:'.length)]
      : [],
  );

  // What the commit does not know: every folder is looked through for new files.
  const queue = [''];
  /** Links, and folders that usually hold what a build made. Git says which of them it leaves out. */
  const doubtful: string[] = [];
  let entries = 0;
  let unopened = false;
  for (let dir = queue.shift(); dir !== undefined && entries < MAX_SCANNED_ENTRIES; ) {
    let found: Dirent[] = [];
    try {
      found = readdirSync(join(worktreeRoot, dir), { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') unopened = true;
    }
    for (const entry of found) {
      entries += 1;
      if (NEVER_SCAN_DIRS.has(entry.name)) continue;
      const rel = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink() ? !links.has(rel) : SKIP_SCAN_DIRS.has(entry.name))
        doubtful.push(rel);
      else if (entry.isDirectory()) queue.push(rel);
      else if (entry.isFile() && SCANNABLE_SOURCE_RE.test(rel) && !known.has(rel))
        changed.push(rel);
    }
    dir = queue.shift();
  }

  const below = newFilesBelow(worktreeRoot, doubtful.slice(0, MAX_DOUBTFUL));
  for (const rel of below ?? [])
    if (SCANNABLE_SOURCE_RE.test(rel) || isFolder(join(worktreeRoot, rel))) changed.push(rel);

  let unread = 0;
  for (const rel of new Set([...changed, ...importers])) {
    if (!usable(rel) || paths.has(rel)) continue;
    if (paths.size < MAX_LOCAL_OVERLAY_CANDIDATES) paths.add(rel);
    else unread += 1;
  }
  for (const rel of beside) if (paths.size < MAX_LOCAL_OVERLAY_CANDIDATES) paths.add(rel);
  return {
    paths: [...paths],
    changed: new Set(changed),
    left: [
      ...(unread > 0
        ? [`${unread} changed ${unread === 1 ? 'file was' : 'files were'} not read again.`]
        : []),
      ...(entries >= MAX_SCANNED_ENTRIES ||
      unopened ||
      below === null ||
      doubtful.length > MAX_DOUBTFUL
        ? ['Not every folder was searched for new files.']
        : []),
    ],
  };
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

/** Says of so many sessions that they are missing. `kind` sets the word "session" into its place. */
export function unreadSessions(
  unread: readonly SessionSummary[],
  kind: (session: string) => string,
): UnreadSessions | undefined {
  const n = unread.length;
  if (n === 0) return undefined;
  return {
    sessionIds: unread.map(({ id }) => id),
    note: `${n} ${kind(n === 1 ? 'session' : 'sessions')} could not be read, so what ${n === 1 ? 'it' : 'they'} changed is not known here.`,
  };
}

export const isAtWork = ({ status }: Pick<SessionSummary, 'status'>): boolean =>
  status === 'working' || status === 'waiting';

export interface PeerSessions {
  peers: PeerSessionRecord[];
  /** Those of which an entry is damaged, with the status that their row in the store gives. */
  unread: SessionSummary[];
}

export function loadRepoPeerSessionsSync(
  home: string,
  targetMainRoot: string | undefined,
  options: {
    excludeSessionId?: string;
    /** Sessions that whoever asks may not be told of. */
    leaveOut?: ReadonlySet<string>;
    limit?: number;
    includeCleanSessions?: boolean;
  } = {},
): PeerSessions {
  if (!targetMainRoot) return { peers: [], unread: [] };
  const paths = daemonPaths(home);
  if (!existsSync(paths.db)) return { peers: [], unread: [] };

  const normTargetMain = normalizeComparePath(targetMainRoot) ?? targetMainRoot;
  const optedInRepos = safeListOptedInRepositories(home);
  const limit = options.limit ?? 30;
  const store = new SqliteStore(paths.db, { readOnly: true });

  try {
    const summaries = store.listSessions(SESSIONS_READ);
    const now = Date.now();

    const matched: PeerSessionRecord[] = [];
    const unread: SessionSummary[] = [];
    for (const summary of summaries) {
      if (matched.length >= limit) break;
      if (options.excludeSessionId && summary.id === options.excludeSessionId) continue;
      if (options.leaveOut?.has(summary.id)) continue;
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

      let state: RunState | undefined;
      try {
        state = rehydrateRunStateFromOpenStore(store, summary.id, summary);
      } catch {
        // One with a damaged entry does not take the answer away from the others.
        unread.push({ ...summary, status: effectiveStatus(summary, now) });
      }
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
        status: effectiveStatus(state, now),
        mainRoot: effectiveMain,
        worktreeRoot: roots.worktreeRoot,
        branch: state.worktree?.branch ?? state.gitBranch ?? state.git.branch,
        filesByKey,
      });
    }

    return { peers: matched, unread };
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

/** A session with every file placed in the repository this command found for it. */
function placedState(
  state: RunState,
  roots: { mainRoot: string | undefined; worktreeRoot: string | undefined },
  status: SessionStatus,
): RunState {
  const { mainRoot, worktreeRoot } = roots;
  if (!mainRoot || !worktreeRoot) return { ...state, status };
  const fileLocations = Object.fromEntries(
    Object.keys(state.files).map((path) => [
      path,
      ownEntry(state.fileLocations, path) ?? {
        root: worktreeRoot,
        path: canonicalFileKey(path, worktreeRoot, state.cwd),
        ...(mainRoot !== worktreeRoot ? { mainRoot } : {}),
      },
    ]),
  );
  const worktree = {
    name: basename(worktreeRoot),
    ...state.worktree,
    root: worktreeRoot,
    mainRoot,
  };
  return { ...state, status, fileLocations, worktree };
}

export function resolveLocalSessionUnderstanding(
  home: string,
  state: RunState,
  leaveOut?: ReadonlySet<string>,
): LocalSessionUnderstanding {
  const optedInRepos = safeListOptedInRepositories(home);
  const roots = inferSessionRoots(state, optedInRepos);
  const { peers, unread } = loadRepoPeerSessionsSync(home, roots.mainRoot, {
    excludeSessionId: state.sessionId,
    ...(leaveOut ? { leaveOut } : {}),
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

  const missing: string[] = [];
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
    const { map: overlaid, left } = mapOfFolderSync(
      mapsService,
      cached.map,
      { worktreeRoot: bucket.worktreeRoot, mainRoot: opted.root },
      bucket.relPaths,
    );
    missing.push(...left);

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

  // Overlaps and freshness are the daemon's answer, so this command and the page say the same.
  const primaryMap = roots.mainRoot
    ? overlaidMapsByMain.get(normalizeComparePath(roots.mainRoot) ?? roots.mainRoot)
    : undefined;
  const dependentsOf = (key: string) => dependentsForKeysInMap(primaryMap, [key]);
  const now = Date.now();
  const self = placedState(state, roots, effectiveStatus(state, now));
  const peerEntries = peers.map((peer) => ({
    summary: { ...peer.summary, status: peer.status },
    state: placedState(peer.state, peer, peer.status),
  }));
  const optedForMain = roots.mainRoot
    ? optedInRepos.find(
        (r) =>
          (normalizeComparePath(r.root) ?? r.root) ===
          (normalizeComparePath(roots.mainRoot) ?? roots.mainRoot),
      )
    : undefined;
  const crossLaneOverlaps = computeCrossLaneOverlaps(self, peerEntries, dependentsOf);
  const freshness = computeSessionFreshness(self, peerEntries, {
    latestRepoHead: optedForMain ? readHeadCommitSync(optedForMain.gitDir) : undefined,
    mapOrDependents: dependentsOf,
    now,
  });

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
    concurrentCollisions: freshness.concurrentCollisions ?? [],
    supersedingSessions: freshness.supersedingSessions ?? [],
    unread: unreadSessions(
      unread.filter(isAtWork),
      (session) => `other ${session} at work in this project`,
    ),
    missing,
  };
}

export interface DriftOptions {
  since?: string | undefined;
  links?: CanvasLinksInput | undefined;
  unread?: UnreadSessions | undefined;
  missing?: readonly string[] | undefined;
}

export const evaluateSessionDriftFromState = (
  state: RunState,
  options: DriftOptions = {},
): CheckSessionResult => evaluateSessionDrift(state, options).result;

/** The answer of the check, and its failures once more as the text names them. */
export function evaluateSessionDrift(
  state: RunState,
  options: DriftOptions = {},
): { result: CheckSessionResult; failed: string[] } {
  const view = projectSession(state);
  const scope = parseSinceScope(options.since, view.turns.length);
  const delta = computeSessionDelta(view, scope, options.links);
  const unverifiedFiles = view.changes.files.filter(isUnchecked).map((f) => f.path);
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

  const { unread } = options;
  const others = [
    ...collisionLines(concurrentCollisions ?? [], (name) => `\`${name}\``),
    ...(unread ? [unread.note] : []),
  ];
  const extraLines =
    others.length > 0
      ? [
          '',
          '### 4. Other sessions at work on the same files',
          ...others.map((line) => `- ${line}`),
        ]
      : [];

  const steeringBrief: CompiledSteeringBrief =
    extraLines.length > 0
      ? {
          ...baseSteeringBrief,
          markdown: `${baseSteeringBrief.markdown}\n${extraLines.join('\n')}`,
        }
      : baseSteeringBrief;

  const failures = openFailures(view.verified.runs);
  const result: CheckSessionResult = {
    sessionId: state.sessionId,
    since: options.since ?? 'last-pass',
    hasDrift: false,
    verdict: view.verdict,
    openFailures: failures.map((run) => `${run.command}: ${run.label}`),
    counts: delta.counts,
    unverifiedFiles,
    unverifiedDependents: delta.blastRadiusDelta.unverifiedDependentsAfter,
    grounding,
    ...(freshness ? { freshness } : {}),
    ...(concurrentCollisions && concurrentCollisions.length > 0 ? { concurrentCollisions } : {}),
    ...(supersedingSessions && supersedingSessions.length > 0 ? { supersedingSessions } : {}),
    ...(unread ? { unreadSessions: unread } : {}),
    ...(options.missing?.length ? { missing: options.missing } : {}),
    delta,
    steeringBrief,
  };
  result.hasDrift = driftReasons(result).length > 0;
  return { result, failed: failures.map((run) => failedCheck(run, state.cwd)) };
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
  if (arg === '--help' || arg === '-h' || argv.includes('--help') || argv.includes('-h')) {
    io.out(CHECK_SESSION_HELP);
    return 0;
  }

  const home = options.home ?? salidiumHome;
  const cwd = options.cwd ?? process.cwd();
  const jsonOutput = options.json ?? argv.includes('--json');
  const wrong = wrongGateFlag('check-session', argv);
  if (wrong !== undefined) {
    io.err(`${wrong}\n`);
    return 2;
  }
  const failOnDrift = argv.includes('--fail-on-drift');
  let sinceArg = 'last-pass';
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i] ?? '';
    if (token.startsWith('--since=')) {
      sinceArg = token.slice('--since='.length);
      if (!isValidSinceValue(sinceArg)) {
        io.err(
          `Invalid --since value "${sinceArg}": expected last-pass, prev-turn, last-turn, baseline, or a non-negative sequence number.\n`,
        );
        return 2;
      }
    } else if (token === '--since') {
      const next = argv[i + 1];
      if (next === undefined || !isValidSinceValue(next)) {
        io.err(
          `Invalid --since value "${next ?? ''}": expected last-pass, prev-turn, last-turn, baseline, or a non-negative sequence number.\n`,
        );
        return 2;
      }
      sinceArg = next;
      i++;
    }
  }
  const requestedId = arg && !arg.startsWith('--') ? arg : undefined;

  // Fast path: evaluate directly from SQLite store in <10ms if present.
  let state: RunState | undefined;
  let page: SessionPage | undefined;
  let noPage: string | undefined;
  let silent = '';
  try {
    const id = findSessionId(home, requestedId, { cwd });
    if (id && jsonOutput) state = loadRunState(home, id);
    else if (id) ({ state, page } = (await stateAndPage(home, id)) ?? {});
  } catch (error) {
    if (!(error instanceof SeveralSessionsError)) throw error;
    io.err(`${error.message}\n`);
    return 1;
  }

  // Fallback to live daemon snapshot if not yet flushed to SQLite.
  if (!state) {
    const d = readDaemonJson(home);
    const presence = await presenceSoon(d);
    if (d && presence === 'unresponsive') silent = silentDaemon(d, home);
    if (d && presence === 'reachable') {
      try {
        let sessionId = requestedId;
        if (!sessionId) {
          const listRes = await askDaemon(d, '/api/sessions');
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
          const query = encodeURIComponent(sessionSearchQuery(sessionId));
          const listRes = await askDaemon(d, `/api/sessions/search?q=${query}`);
          if (listRes.ok) {
            const { sessions } = (await listRes.json()) as { sessions: SessionSummary[] };
            const pick = pickSession(sessions, sessionId);
            if (pick.kind === 'several') {
              io.err(sessionNotPicked(sessionId, pick));
              return 1;
            }
            if (pick.kind === 'one') sessionId = pick.session.id;
          }
        }
        if (sessionId) {
          const stateRes = await askDaemon(
            d,
            `/api/sessions/${encodeURIComponent(sessionId)}/state`,
          );
          if (stateRes.ok) {
            const rawPayload = (await stateRes.json()) as unknown;
            const rawState = (
              rawPayload && typeof rawPayload === 'object' && 'state' in rawPayload
                ? (rawPayload as { state: unknown }).state
                : rawPayload
            ) as RunState;
            state = reviveState(rawState);
            // An older daemon has no page. The rest of the answer stands without it.
            if (!jsonOutput)
              page = await daemonPage(d, sessionId).catch((error: Error) => {
                noPage = error.message;
                return undefined;
              });
          }
        }
      } catch (error) {
        // The missing session is reported below.
        if (isTimeout(error)) silent = NOT_IN_TIME;
      }
    }
  }

  if (!state) {
    const none = requestedId
      ? sessionNotPicked(requestedId, { kind: 'none' })
      : 'No session is recorded for this folder. Name one with its id.\n';
    // A session that began just now may be known to the daemon alone.
    io.err(none + silent);
    return 1;
  }

  const understanding = resolveLocalSessionUnderstanding(home, state);

  const { result, failed } = evaluateSessionDrift(state, { since: sinceArg, ...understanding });
  const code = failOnDrift && result.hasDrift ? 2 : 0;

  if (jsonOutput) {
    io.out(`${JSON.stringify(result, null, 2)}\n`);
    return code;
  }

  const text = checkText(page, result, {
    outcome: {
      drift: failOnDrift ? 'Exit code 2' : 'Exit code 0, and 2 with --fail-on-drift',
      none: 'Exit code 0',
    },
    noPage,
    failed,
  });
  io.out(`${text}\n`);
  return code;
}
