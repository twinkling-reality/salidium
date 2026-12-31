import { join, posix } from 'node:path';
import type { Redactor, RunState, RevisionAnchor as RunStateAnchor } from '@salidium/core';
import {
  createRedactor,
  judgeSession,
  OWN_PLACEHOLDER,
  ownEntry,
  WORKING_STALE_MS,
} from '@salidium/core';
import {
  type ChangedFile,
  EXECUTION_LINKS_LIMITS,
  type ExecutionLinks,
  ExecutionLinksSchema,
  FILE_EDGE_KINDS,
  type FileLink,
  hasUnprintable,
  linkExecution,
  type ModuleLink,
  type ModuleRef,
  type ProjectMap,
  type ProjectMapService,
  type RepositoryResolution,
  type RevisionAnchor,
  type RouteResult,
  repositoriesOf,
  repositoryOf,
  representable,
  resolveRepository,
  type SessionAnchors,
  type SessionLinksHandlerFactory,
} from '@salidium/project-map';
import {
  type ConcurrentCollisionRef,
  type CrossLaneOverlap,
  CrossLaneOverlapSchema,
  type SessionFreshness,
  SessionFreshnessSchema,
  type SessionStatus,
  type SessionSummary,
  type SupersedingSessionRef,
} from '@salidium/protocol';
import { z } from 'zod';
import type { Logger } from '../logging/logger.ts';
import { readHeadCommit } from '../projectMap/head.ts';
import { isUserSession, type SessionRegistry } from '../sessions/sessionRegistry.ts';

export type { CrossLaneOverlap };

export interface SessionLinks extends ExecutionLinks {
  crossLaneOverlaps?: CrossLaneOverlap[];
  freshness?: SessionFreshness;
}

export const SessionExecutionLinksSchema = ExecutionLinksSchema.extend({
  crossLaneOverlaps: z.array(CrossLaneOverlapSchema).optional(),
  freshness: SessionFreshnessSchema.optional(),
});

export interface CrossLaneSessionDescriptor {
  sessionId?: string;
  id?: string;
  sessionTitle?: string;
  title?: string;
  status?: SessionStatus;
  mainRoot?: string;
  repository?: string;
  worktreeRoot?: string;
  worktreeName?: string;
  branch?: string;
  editedFiles?: Iterable<string>;
  changedFiles?: Iterable<string | ChangedFile>;
  state?: RunState;
  summary?: SessionSummary;
}

export interface PeerSessionEntry {
  summary?: SessionSummary;
  state?: RunState;
}

export type FreshnessPeerInput = PeerSessionEntry | CrossLaneSessionDescriptor | RunState;

export interface ComputeSessionFreshnessOptions {
  latestRepoHead?: string;
  mapOrDependents?: ReverseImportGraph;
  now?: number;
}

export type ReverseImportGraph =
  | ProjectMap
  | ReadonlyMap<string, Iterable<string>>
  | Record<string, Iterable<string>>
  | ((filePath: string) => Iterable<string>);

const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** Documents kept, by session, and for how long one may be served again unchanged. */
const DOCUMENTS = 64;
const DOCUMENT_MS = 60_000;
/** Bounded peer window inspected for cross-lane overlaps and causal session freshness. */
const MAX_PEER_SESSIONS = 40;

function resolveSessionStatus(
  status: SessionStatus,
  lastEventAt: string | undefined,
  at: number,
): SessionStatus {
  if (status === 'working' && lastEventAt) {
    const age = at - Date.parse(lastEventAt);
    if (Number.isFinite(age) && age > WORKING_STALE_MS) return 'idle';
  }
  return status;
}

export interface SessionLinksDeps {
  registry: Pick<SessionRegistry, 'readSession'> &
    Partial<Pick<SessionRegistry, 'listSessions' | 'ready'>>;
  /**
   * Whether the consumer contract describes a stored session (its `entryOf` rule). Links never
   * serves a session the contract leaves out. Without it, user sessions are served.
   */
  represents?: (summary: SessionSummary) => boolean;
  now?: () => number;
  /** The redactor the carry-whole-or-withhold checks use. Tests count its calls. */
  redactor?: () => Redactor;
  log: Logger;
}

/**
 * The `salidium.execution-links` document for one session: where its changed files sit in the
 * codebase, at the revision Salidium observed it at, alongside cross-session overlaps and causal
 * freshness across tracked sessions in the same repository.
 *
 * Both the consumer route (`/project-map/v0/sessions/{id}/links`) and the interface's owner route
 * (`/api/sessions/{id}/links`) serve this, so the opt-in rule cannot differ between them:
 * every repository is reached through `maps`, which refuses one the person has not opted in before
 * reading anything under it.
 */
export function createSessionLinks(deps: SessionLinksDeps) {
  const now = deps.now ?? Date.now;
  const redactorFor = deps.redactor ?? createRedactor;
  const represents = deps.represents ?? isUserSession;
  /** Per base map object: each string's answer to "would the redactor leave it as it is?". */
  const textChecks = new WeakMap<ProjectMap, Map<string, boolean>>();
  const documents = new Map<string, { key: string; at: number; doc: SessionLinks }>();

  function remember(sessionId: string, key: string, doc: SessionLinks): void {
    documents.delete(sessionId);
    documents.set(sessionId, { key, at: now(), doc });
    for (const oldest of documents.keys()) {
      if (documents.size <= DOCUMENTS) break;
      documents.delete(oldest);
    }
  }

  async function document(
    maps: ProjectMapService,
    sessionId: string,
  ): Promise<SessionLinks | undefined> {
    // An id the document cannot carry (over its bound, or unprintable) belongs to no session this
    // view can describe: not found, as on every other session route.
    if (!ExecutionLinksSchema.shape.sessionId.safeParse(sessionId).success) return undefined;
    await deps.registry.ready?.(sessionId);
    const read = deps.registry.readSession(sessionId);
    if (!read || !represents(read.summary)) return undefined;
    const { state } = read;

    const currentAt = now();
    const candidateSummaries = selectCandidatePeerSummaries(
      sessionId,
      state,
      read.summary,
      deps.registry.listSessions?.() ?? [],
      represents,
    );
    const peerKey = candidateSummaries
      .map(
        (s) =>
          `${s.id}:${s.latestSeq}:${resolveSessionStatus(s.status, s.lastEventAt, currentAt)}:${s.lastEventAt ?? ''}`,
      )
      .join(',');

    // The opt-in file's content as the service reads it: any grant, revocation or re-grant changes
    // it, and with it every answer below.
    const key = `${state.latestSeq}\0${JSON.stringify(maps.repositories())}\0${peerKey}`;
    const kept = documents.get(sessionId);
    if (kept && kept.key === key && currentAt - kept.at < DOCUMENT_MS) return kept.doc;

    const redactor = redactorFor();
    const unchanged = (value: string) =>
      !OWN_PLACEHOLDER.test(value) && redactor.redact(value).text === value;
    const all = changedFiles(state);
    // An identifier is carried whole or not at all: a changed path or root the redactor would
    // alter names something else, so the file is counted as withheld rather than half-shown.
    const files = all.filter(
      (file) =>
        representable(file) &&
        unchanged(file.path) &&
        (!file.location ||
          (unchanged(file.location.root) &&
            unchanged(file.location.path) &&
            (file.location.mainRoot === undefined || unchanged(file.location.mainRoot)))),
    );
    const anchors = withheldAnchorText(sessionAnchors(state), unchanged);
    const repositories = new Map<string, RepositoryResolution>();
    const baseMaps = new Map<string, ProjectMap>();

    for (const root of repositoriesOf(files).slice(0, EXECUTION_LINKS_LIMITS.repositories)) {
      const resolved = await resolveRepository(maps, anchors, root);
      if (resolved.status === 'mapped') {
        baseMaps.set(root, resolved.map);
        if (maps.overlayWorkingTree) {
          const byWorktree = collectOverlayCandidatesByWorktree(state, files, root);
          let overlaid = resolved.map;
          for (const [worktreeRoot, candidatePaths] of byWorktree) {
            overlaid = maps.overlayWorkingTree(overlaid, {
              worktreeRoot,
              mainRoot: root,
              candidatePaths,
            });
          }
          repositories.set(
            root,
            overlaid === resolved.map ? resolved : { ...resolved, map: overlaid },
          );
          continue;
        }
      }
      repositories.set(root, resolved);
    }

    const linked = linkExecution({
      sessionId,
      generatedAt: new Date(currentAt).toISOString(),
      anchors,
      files,
      withheld: all.length - files.length,
      repositories,
    });
    const baseDoc = ExecutionLinksSchema.parse(
      withholdMapText(linked, (repository, text) => {
        const baseMap = baseMaps.get(repository);
        if (!baseMap) return unchanged(text);
        let checks = textChecks.get(baseMap);
        if (!checks) {
          checks = new Map();
          textChecks.set(baseMap, checks);
        }
        let answer = checks.get(text);
        if (answer === undefined) {
          answer = unchanged(text);
          checks.set(text, answer);
        }
        return answer;
      }),
    );

    const peerEntries: Array<{ summary: SessionSummary; state?: RunState }> = [];
    for (const peerSummary of candidateSummaries) {
      await deps.registry.ready?.(peerSummary.id);
      const peerRead = deps.registry.readSession(peerSummary.id);
      peerEntries.push({
        summary: peerRead?.summary ?? peerSummary,
        ...(peerRead?.state ? { state: peerRead.state } : {}),
      });
    }

    let primaryGraph: ProjectMap | undefined;
    let primaryMainRoot: string | undefined;
    for (const [root, res] of repositories.entries()) {
      if (!primaryMainRoot) primaryMainRoot = root;
      if (res.status === 'mapped') {
        primaryGraph = res.map;
        primaryMainRoot = root;
        break;
      }
    }
    if (!primaryMainRoot) {
      primaryMainRoot = normalizeLaneSession({ state, summary: read.summary }).mainRoot;
    }

    let latestRepoHead: string | undefined;
    if (primaryMainRoot && maps.isOptedIn(primaryMainRoot)) {
      const diskHead = await readHeadCommit(join(primaryMainRoot, '.git'));
      if (diskHead) latestRepoHead = diskHead;
    }
    if (!latestRepoHead && primaryMainRoot) {
      latestRepoHead = newestObservedHeadInPeers(state, primaryMainRoot, peerEntries);
    }

    const selfDescriptor: CrossLaneSessionDescriptor = {
      sessionId: state.sessionId,
      ...(read.summary.titleSource === 'provider' && read.summary.title
        ? { sessionTitle: redactor.redact(read.summary.title).text }
        : {}),
      status: resolveSessionStatus(read.summary.status, read.summary.lastEventAt, currentAt),
      state,
      summary: {
        ...read.summary,
        ...(read.summary.titleSource === 'provider' ? {} : { title: undefined }),
      },
    };

    const sanitizedPeers: CrossLaneSessionDescriptor[] = peerEntries.map((entry) => ({
      sessionId: entry.summary.id,
      ...(entry.summary.titleSource === 'provider' && entry.summary.title
        ? { sessionTitle: redactor.redact(entry.summary.title).text }
        : {}),
      status: resolveSessionStatus(entry.summary.status, entry.summary.lastEventAt, currentAt),
      ...(entry.state
        ? {
            state: {
              ...entry.state,
              ...(entry.summary.titleSource === 'provider' ? {} : { title: undefined }),
            },
          }
        : {}),
      summary: {
        ...entry.summary,
        ...(entry.summary.titleSource === 'provider' ? {} : { title: undefined }),
      },
    }));

    const rawOverlaps = computeCrossLaneOverlaps(selfDescriptor, sanitizedPeers, primaryGraph);
    const crossLaneOverlaps = sanitizeOverlaps(rawOverlaps, unchanged);

    const rawFreshness = computeSessionFreshness(
      {
        ...state,
        status: resolveSessionStatus(read.summary.status, read.summary.lastEventAt, currentAt),
      },
      peerEntries.map((entry) => ({
        summary: {
          ...entry.summary,
          status: resolveSessionStatus(entry.summary.status, entry.summary.lastEventAt, currentAt),
          ...(entry.summary.titleSource === 'provider' && entry.summary.title
            ? { title: redactor.redact(entry.summary.title).text }
            : { title: undefined }),
        },
        ...(entry.state
          ? {
              state: {
                ...entry.state,
                status: resolveSessionStatus(
                  entry.summary.status,
                  entry.summary.lastEventAt,
                  currentAt,
                ),
                ...(entry.summary.titleSource === 'provider' && entry.summary.title
                  ? { title: redactor.redact(entry.summary.title).text }
                  : { title: undefined }),
              },
            }
          : {}),
      })),
      {
        ...(latestRepoHead ? { latestRepoHead } : {}),
        ...(primaryGraph ? { mapOrDependents: primaryGraph } : {}),
        now: currentAt,
      },
    );
    const freshness = sanitizeFreshness(rawFreshness, unchanged, (s) => redactor.redact(s).text);

    const doc: SessionLinks = SessionExecutionLinksSchema.parse({
      ...baseDoc,
      ...(crossLaneOverlaps.length > 0 ? { crossLaneOverlaps } : {}),
      freshness,
    });

    // A refusal for now (busy, or a bound) is asked again next time rather than served from here.
    if (![...repositories.values()].some((r) => r.status === 'map-unavailable'))
      remember(sessionId, key, doc);
    return doc;
  }

  const handler: SessionLinksHandlerFactory = ({ maps }) => {
    return async ({ sessionId }): Promise<RouteResult> => {
      try {
        const doc = await document(maps, sessionId);
        if (!doc) return { status: 404, error: 'not-found', message: 'no such session' };
        return { status: 200, body: doc };
      } catch (error) {
        deps.log.warn('execution links failed', { sessionId, err: String(error) });
        return { status: 500, error: 'internal', message: 'the links could not be computed' };
      }
    };
  };

  return { document, handler };
}

function selectCandidatePeerSummaries(
  sessionId: string,
  state: RunState,
  summary: SessionSummary,
  allSummaries: readonly SessionSummary[],
  represents: (s: SessionSummary) => boolean,
): SessionSummary[] {
  const knownRoots = new Set<string>();
  const addRoot = (r: string | undefined) => {
    if (r) knownRoots.add(r.replace(/\/+$/, ''));
  };
  addRoot(summary.worktree?.mainRoot);
  addRoot(summary.worktree?.root);
  addRoot(summary.repoRoot);
  addRoot(state.worktree?.mainRoot);
  addRoot(state.worktree?.root);
  addRoot(state.repoRoot);
  for (const loc of Object.values(state.fileLocations)) {
    if (loc) {
      addRoot(loc.root);
      addRoot(loc.mainRoot);
    }
  }

  const sameRepo: SessionSummary[] = [];
  const fallbackRecent: SessionSummary[] = [];
  for (const candidate of allSummaries) {
    if (candidate.id === sessionId || !represents(candidate)) continue;
    const candRoots = [
      candidate.worktree?.mainRoot,
      candidate.worktree?.root,
      candidate.repoRoot,
      candidate.cwd,
    ]
      .filter((v): v is string => Boolean(v))
      .map((v) => v.replace(/\/+$/, ''));

    const matchesKnown =
      knownRoots.size > 0 &&
      candRoots.some((cr) => {
        if (knownRoots.has(cr)) return true;
        for (const kr of knownRoots) {
          if (cr.startsWith(`${kr}/`) || kr.startsWith(`${cr}/`)) return true;
        }
        return false;
      });

    if (matchesKnown) {
      sameRepo.push(candidate);
      if (sameRepo.length >= MAX_PEER_SESSIONS) break;
    } else if (fallbackRecent.length < MAX_PEER_SESSIONS) {
      fallbackRecent.push(candidate);
    }
  }

  if (sameRepo.length >= MAX_PEER_SESSIONS) return sameRepo;
  const combined = [...sameRepo];
  const seen = new Set(sameRepo.map((s) => s.id));
  for (const item of fallbackRecent) {
    if (combined.length >= MAX_PEER_SESSIONS) break;
    if (!seen.has(item.id)) {
      seen.add(item.id);
      combined.push(item);
    }
  }
  return combined;
}

function collectOverlayCandidatesByWorktree(
  state: RunState,
  files: readonly ChangedFile[],
  mainRoot: string,
): Map<string, string[]> {
  const byWorktree = new Map<string, string[]>();
  const addCandidate = (wt: string, relPath: string) => {
    if (!wt || !relPath) return;
    let list = byWorktree.get(wt);
    if (!list) {
      list = [];
      byWorktree.set(wt, list);
    }
    if (!list.includes(relPath)) list.push(relPath);
  };

  for (const file of files) {
    if (file.location && repositoryOf(file.location) === mainRoot) {
      addCandidate(file.location.root, file.location.path);
    }
  }

  if (byWorktree.size === 0) {
    const fallbackWt =
      (state.worktree?.mainRoot === mainRoot ? state.worktree.root : undefined) ??
      (state.repoRoot === mainRoot ? state.repoRoot : undefined);
    if (fallbackWt && carriableRoot(fallbackWt)) {
      for (const file of files) {
        const rel = normalizeRelativeFile(file.path, fallbackWt, mainRoot);
        if (rel && !rel.startsWith('/')) addCandidate(fallbackWt, rel);
      }
    }
  }

  return byWorktree;
}

function newestObservedHeadInPeers(
  sessionState: RunState,
  mainRoot: string,
  peers: ReadonlyArray<{ summary: SessionSummary; state?: RunState }>,
): string | undefined {
  const selfAt = sessionState.lastEventAt ?? sessionState.endedAt ?? sessionState.startedAt ?? '';
  let bestAt = selfAt;
  let bestHead: string | undefined;

  for (const peer of peers) {
    const peerState = peer.state;
    if (!peerState) continue;
    const normalized = normalizeLaneSession({ state: peerState, summary: peer.summary });
    if (normalized.mainRoot !== mainRoot) continue;
    const lastCommit = peerState.git.commits.at(-1);
    if (lastCommit && FULL_SHA.test(lastCommit.sha) && lastCommit.at > bestAt) {
      bestAt = lastCommit.at;
      bestHead = lastCommit.sha;
    }
    const turnEnd = peerState.git.atTurnEnd;
    if (turnEnd?.head && FULL_SHA.test(turnEnd.head) && turnEnd.at > bestAt) {
      const turnEndAnchor = anchor(peerState, turnEnd);
      if (turnEndAnchor?.repository === mainRoot) {
        bestAt = turnEnd.at;
        bestHead = turnEnd.head;
      }
    }
  }

  return bestHead;
}

function sanitizeOverlaps(
  overlaps: readonly CrossLaneOverlap[],
  unchanged: (value: string) => boolean,
): CrossLaneOverlap[] {
  const out: CrossLaneOverlap[] = [];
  for (const overlap of overlaps) {
    if (!unchanged(overlap.sessionId)) continue;
    const sharedFiles = overlap.sharedFiles.filter((f) => !hasUnprintable(f) && unchanged(f));
    const sharedDependents = overlap.sharedDependents.filter(
      (d) => !hasUnprintable(d) && unchanged(d),
    );
    if (sharedFiles.length === 0 && sharedDependents.length === 0) continue;
    const keepWorktree =
      overlap.worktreeRoot !== undefined &&
      !hasUnprintable(overlap.worktreeRoot) &&
      unchanged(overlap.worktreeRoot);
    const keepBranch =
      overlap.branch !== undefined && !hasUnprintable(overlap.branch) && unchanged(overlap.branch);
    out.push({
      sessionId: overlap.sessionId,
      ...(overlap.sessionTitle !== undefined && !hasUnprintable(overlap.sessionTitle)
        ? { sessionTitle: overlap.sessionTitle }
        : {}),
      ...(overlap.status !== undefined ? { status: overlap.status } : {}),
      ...(overlap.sameWorktree !== undefined ? { sameWorktree: overlap.sameWorktree } : {}),
      ...(keepWorktree && overlap.worktreeRoot !== undefined
        ? {
            worktreeRoot: overlap.worktreeRoot,
            ...(overlap.worktreeName !== undefined ? { worktreeName: overlap.worktreeName } : {}),
          }
        : {}),
      ...(keepBranch && overlap.branch !== undefined ? { branch: overlap.branch } : {}),
      sharedFiles,
      sharedDependents,
    });
  }
  return out;
}

function sanitizeFreshness(
  freshness: SessionFreshness,
  unchanged: (value: string) => boolean,
  redactText: (value: string) => string,
): SessionFreshness {
  const concurrentCollisions = freshness.concurrentCollisions?.flatMap((col) => {
    if (!unchanged(col.sessionId)) return [];
    const sharedFiles = col.sharedFiles.filter((f) => !hasUnprintable(f) && unchanged(f));
    const sharedDependents = col.sharedDependents.filter((d) => !hasUnprintable(d) && unchanged(d));
    if (sharedFiles.length === 0 && sharedDependents.length === 0) return [];
    const keepWorktree =
      col.worktreeRoot !== undefined &&
      !hasUnprintable(col.worktreeRoot) &&
      unchanged(col.worktreeRoot);
    const keepBranch =
      col.branch !== undefined && !hasUnprintable(col.branch) && unchanged(col.branch);
    return [
      {
        sessionId: col.sessionId,
        ...(col.sessionTitle !== undefined && !hasUnprintable(col.sessionTitle)
          ? { sessionTitle: redactText(col.sessionTitle) }
          : {}),
        ...(col.status !== undefined ? { status: col.status } : {}),
        sameWorktree: col.sameWorktree,
        ...(keepWorktree && col.worktreeRoot !== undefined
          ? {
              worktreeRoot: col.worktreeRoot,
              ...(col.worktreeName !== undefined ? { worktreeName: col.worktreeName } : {}),
            }
          : {}),
        ...(keepBranch && col.branch !== undefined ? { branch: col.branch } : {}),
        sharedFiles,
        sharedDependents,
      } satisfies ConcurrentCollisionRef,
    ];
  });

  const supersedingSessions = freshness.supersedingSessions?.flatMap((sup) => {
    if (!unchanged(sup.sessionId)) return [];
    const sharedFiles = sup.sharedFiles.filter((f) => !hasUnprintable(f) && unchanged(f));
    if (sharedFiles.length === 0) return [];
    return [
      {
        sessionId: sup.sessionId,
        ...(sup.sessionTitle !== undefined && !hasUnprintable(sup.sessionTitle)
          ? { sessionTitle: redactText(sup.sessionTitle) }
          : {}),
        ...(sup.status !== undefined ? { status: sup.status } : {}),
        sharedFiles,
        ...(sup.verifiedAfter !== undefined ? { verifiedAfter: sup.verifiedAfter } : {}),
        ...(sup.latestChangeAt !== undefined ? { latestChangeAt: sup.latestChangeAt } : {}),
      } satisfies SupersedingSessionRef,
    ];
  });

  return {
    state: freshness.state,
    epistemic: freshness.epistemic,
    summary: redactText(freshness.summary),
    ...(freshness.anchoredHead !== undefined ? { anchoredHead: freshness.anchoredHead } : {}),
    ...(freshness.currentHead !== undefined ? { currentHead: freshness.currentHead } : {}),
    ...(supersedingSessions && supersedingSessions.length > 0 ? { supersedingSessions } : {}),
    ...(concurrentCollisions && concurrentCollisions.length > 0 ? { concurrentCollisions } : {}),
  };
}

/**
 * Changed files, newest change first, each with the location observed when it was live alongside
 * its recorded change kinds and diff hunks so `linkExecution` populates `surfaceChanged` and
 * neighbour `impactKind`.
 */
export function changedFiles(state: RunState): ChangedFile[] {
  return Object.values(state.files)
    .sort((a, b) => b.lastChangeSeq - a.lastChangeSeq || (a.path < b.path ? -1 : 1))
    .map((file) => ({
      path: file.path,
      // Absent means Salidium never looked; null means it looked and found no repository.
      location: ownEntry(state.fileLocations, file.path),
      ...(file.kinds.length > 0 ? { changeKinds: file.kinds } : {}),
      ...(file.lastHunks && file.lastHunks.length > 0 ? { hunks: file.lastHunks } : {}),
    }));
}

/**
 * Anchor text the redactor would change is not carried: a branch becomes null, and a root or
 * repository becomes null too, which leaves that anchor offered to no repository. HEAD still is.
 */
function withheldAnchorText(
  anchors: SessionAnchors,
  unchanged: (value: string) => boolean,
): SessionAnchors {
  const keep = (a: RevisionAnchor | null): RevisionAnchor | null => {
    if (!a) return a;
    const place =
      (a.root === null || unchanged(a.root)) && (a.repository === null || unchanged(a.repository));
    return {
      ...a,
      root: place ? a.root : null,
      repository: place ? a.repository : null,
      branch: a.branch !== null && !unchanged(a.branch) ? null : a.branch,
    };
  };
  return { atStart: keep(anchors.atStart), atLatestTurnEnd: keep(anchors.atLatestTurnEnd) };
}

/**
 * One anchor, with the main repository it was read in.
 *
 * A snapshot names the working tree it read, which may be a linked worktree. Its main repository is
 * taken only from what Salidium observed while the session ran, the location of a file changed in
 * that tree; otherwise the tree stands for itself. Nothing is read from disk now, because the disk
 * now says nothing about the disk then, and at worst a repository then reads `no-revision` rather
 * than borrow a revision that is not its own.
 */
function anchor(state: RunState, value: RunStateAnchor | undefined): RevisionAnchor | null {
  if (!value) return null;
  const branch =
    value.branch !== undefined && value.branch.length <= EXECUTION_LINKS_LIMITS.branchLength
      ? value.branch
      : null;
  const carriable = carriableRoot(value.root);
  const observed = carriable
    ? Object.values(state.fileLocations).find((location) => location?.root === value.root)
    : undefined;
  return {
    root: carriable ? value.root : null,
    repository: !carriable ? null : observed ? repositoryOf(observed) : value.root,
    head: value.head && FULL_SHA.test(value.head) ? value.head : null,
    branch,
    at: value.at,
    provenance: 'observed',
  };
}

/** Each boundary's anchor names the repository it read, so a session that moved is not misread. */
export function sessionAnchors(state: RunState): SessionAnchors {
  return {
    atStart: anchor(state, state.git.atStart),
    atLatestTurnEnd: anchor(state, state.git.atTurnEnd),
  };
}

function carriableRoot(root: string): boolean {
  return (
    root.startsWith('/') &&
    root.length <= EXECUTION_LINKS_LIMITS.pathLength &&
    !hasUnprintable(root)
  );
}

/**
 * The document with every map-derived element whose text the redactor would alter left out, and
 * how many were. A path or name that crosses altered names something else, and a placeholder longer
 * than what it replaced could push a value past its bound, so the element is withheld, as the
 * session's own identifiers are. Only what the document carries is checked: the changed files'
 * modules and neighbours, and the containing modules' dependents, never the rest of the map.
 */
export function withholdMapText(
  doc: ExecutionLinks,
  unchanged: (repository: string, text: string) => boolean,
): ExecutionLinks {
  let withheld = 0;
  let omitted = 0;
  const moduleOk = (ok: (text: string) => boolean, module: ModuleRef) =>
    ok(module.id) && ok(module.manifest) && (module.name === null || ok(module.name));
  const files: FileLink[] = [];
  for (const file of doc.files) {
    const repository = file.repository;
    if (file.status !== 'linked' || repository === null) {
      files.push(file);
      continue;
    }
    const ok = (text: string) => unchanged(repository, text);
    if (file.node !== null && !ok(file.node)) {
      omitted += 1;
      continue;
    }
    let role = file.role;
    if (role && !ok(role.rule)) {
      role = null;
      withheld += 1;
    }
    const modules = file.modules.filter((m) => {
      const keep = moduleOk(ok, m.module) && ok(m.rule);
      if (!keep) withheld += 1;
      return keep;
    });
    let dropped = 0;
    const neighbours = file.neighbours.flatMap((n) => {
      const keep =
        ok(n.node) &&
        (n.path === null || ok(n.path)) &&
        (n.name === null || ok(n.name)) &&
        ok(n.rule) &&
        (n.role === null || ok(n.role.rule));
      if (!keep) {
        dropped += 1;
        return [];
      }
      const evidence = n.evidence.filter((e) => ok(e.path));
      return [evidence.length === n.evidence.length ? n : { ...n, evidence }];
    });
    withheld += dropped;
    files.push({
      ...file,
      role,
      modules,
      neighbours,
      neighboursTotal: file.neighboursTotal - dropped,
    });
  }
  const modules: ModuleLink[] = [];
  for (const entry of doc.modules) {
    const ok = (text: string) => unchanged(entry.repository, text);
    if (!moduleOk(ok, entry.module)) {
      withheld += 1;
      continue;
    }
    let dropped = 0;
    const dependents = entry.dependents.filter((d) => {
      const keep = moduleOk(ok, d.module) && ok(d.rule);
      if (!keep) dropped += 1;
      return keep;
    });
    withheld += dropped;
    modules.push({ ...entry, dependents, dependentsTotal: entry.dependentsTotal - dropped });
  }
  return {
    ...doc,
    files,
    modules,
    filesOmitted: doc.filesOmitted + omitted,
    mapElementsWithheld: doc.mapElementsWithheld + withheld,
  };
}

interface NormalizedLaneSession {
  sessionId: string;
  sessionTitle?: string;
  status?: SessionStatus;
  mainRoot?: string;
  worktreeRoot?: string;
  worktreeName?: string;
  branch?: string;
  lastEventAt?: string;
  editedFiles: Set<string>;
}

function isRunState(value: CrossLaneSessionDescriptor | FreshnessPeerInput): value is RunState {
  return (
    typeof value === 'object' &&
    value !== null &&
    'files' in value &&
    'fileLocations' in value &&
    'git' in value &&
    'sessionId' in value
  );
}

function normalizeRelativeFile(rawPath: string, worktreeRoot?: string, mainRoot?: string): string {
  const clean = rawPath.startsWith('file:') ? rawPath.slice('file:'.length) : rawPath;
  if (worktreeRoot && clean.startsWith(`${worktreeRoot}/`)) {
    return clean.slice(worktreeRoot.length + 1);
  }
  if (mainRoot && clean.startsWith(`${mainRoot}/`)) {
    return clean.slice(mainRoot.length + 1);
  }
  return clean.replace(/^\/+/, '');
}

function normalizeLaneSession(input: CrossLaneSessionDescriptor | RunState): NormalizedLaneSession {
  const descriptor: CrossLaneSessionDescriptor = isRunState(input) ? { state: input } : input;
  const state = descriptor.state;
  const summary = descriptor.summary;

  const sessionId = descriptor.sessionId ?? descriptor.id ?? summary?.id ?? state?.sessionId ?? '';
  const sessionTitle =
    descriptor.sessionTitle ?? descriptor.title ?? summary?.title ?? state?.title;
  const status = descriptor.status ?? summary?.status ?? state?.status;
  const branch =
    descriptor.branch ??
    state?.worktree?.branch ??
    state?.git.atTurnEnd?.branch ??
    state?.git.atStart?.branch ??
    state?.gitBranch ??
    summary?.worktree?.branch;

  const firstLoc = state
    ? Object.values(state.fileLocations).find((loc) => loc !== null && loc !== undefined)
    : undefined;

  const worktreeRoot =
    descriptor.worktreeRoot ??
    state?.worktree?.root ??
    summary?.worktree?.root ??
    firstLoc?.root ??
    state?.git.atTurnEnd?.root ??
    state?.git.atStart?.root ??
    state?.repoRoot ??
    summary?.repoRoot ??
    state?.cwd ??
    summary?.cwd;

  const mainRoot =
    descriptor.mainRoot ??
    descriptor.repository ??
    state?.worktree?.mainRoot ??
    summary?.worktree?.mainRoot ??
    (firstLoc ? repositoryOf(firstLoc) : undefined) ??
    state?.repoRoot ??
    summary?.repoRoot ??
    worktreeRoot;

  const worktreeName =
    descriptor.worktreeName ??
    state?.worktree?.name ??
    summary?.worktree?.name ??
    (worktreeRoot ? posix.basename(worktreeRoot.replaceAll('\\', '/')) : undefined);

  const lastEventAt =
    summary?.lastEventAt ?? state?.lastEventAt ?? summary?.endedAt ?? state?.endedAt;

  const editedFiles = new Set<string>();
  if (descriptor.editedFiles) {
    for (const file of descriptor.editedFiles) {
      const rel = normalizeRelativeFile(file, worktreeRoot, mainRoot);
      if (rel) editedFiles.add(rel);
    }
  } else if (descriptor.changedFiles) {
    for (const item of descriptor.changedFiles) {
      if (typeof item === 'string') {
        const rel = normalizeRelativeFile(item, worktreeRoot, mainRoot);
        if (rel) editedFiles.add(rel);
      } else {
        const rel = item.location?.path ?? normalizeRelativeFile(item.path, worktreeRoot, mainRoot);
        if (rel) editedFiles.add(rel);
      }
    }
  } else if (state) {
    for (const file of changedFiles(state)) {
      const fileRoot = file.location?.root ?? worktreeRoot;
      const fileMain = file.location ? repositoryOf(file.location) : mainRoot;
      const rel = file.location?.path ?? normalizeRelativeFile(file.path, fileRoot, fileMain);
      if (rel) editedFiles.add(rel);
    }
  }

  return {
    sessionId,
    ...(sessionTitle !== undefined ? { sessionTitle } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(mainRoot !== undefined ? { mainRoot } : {}),
    ...(worktreeRoot !== undefined ? { worktreeRoot } : {}),
    ...(worktreeName !== undefined ? { worktreeName } : {}),
    ...(branch !== undefined ? { branch } : {}),
    ...(lastEventAt !== undefined ? { lastEventAt } : {}),
    editedFiles,
  };
}

function buildDependentsLookup(
  graph?: ReverseImportGraph,
): (filePath: string) => ReadonlySet<string> {
  if (!graph) return () => new Set<string>();
  if (typeof graph === 'function') {
    return (filePath: string) =>
      new Set(
        Array.from(graph(filePath), (p) => (p.startsWith('file:') ? p.slice('file:'.length) : p)),
      );
  }
  if (typeof graph === 'object' && 'edges' in graph && Array.isArray(graph.edges)) {
    const fileEdgeKinds = new Set<string>(FILE_EDGE_KINDS);
    const rev = new Map<string, Set<string>>();
    for (const edge of graph.edges) {
      if (
        !fileEdgeKinds.has(edge.kind) ||
        !edge.from.startsWith('file:') ||
        !edge.to.startsWith('file:')
      ) {
        continue;
      }
      const importer = edge.from.slice('file:'.length);
      const target = edge.to.slice('file:'.length);
      if (importer === target) continue;
      let set = rev.get(target);
      if (!set) {
        set = new Set<string>();
        rev.set(target, set);
      }
      set.add(importer);
    }
    return (filePath: string) => {
      const clean = filePath.startsWith('file:') ? filePath.slice('file:'.length) : filePath;
      return rev.get(clean) ?? new Set<string>();
    };
  }
  if (graph instanceof Map) {
    return (filePath: string) => {
      const raw = (graph.get(filePath) ?? graph.get(`file:${filePath}`) ?? []) as Iterable<string>;
      return new Set(
        Array.from(raw, (p: string) => (p.startsWith('file:') ? p.slice('file:'.length) : p)),
      );
    };
  }
  const record = graph as Record<string, Iterable<string>>;
  return (filePath: string) => {
    const raw = record[filePath] ?? record[`file:${filePath}`] ?? [];
    return new Set(Array.from(raw, (p) => (p.startsWith('file:') ? p.slice('file:'.length) : p)));
  };
}

/**
 * Detects when peer sessions in the same canonical repository (`mainRoot`) — across both
 * same-worktree (`sameWorktree: true`) and distinct-worktree (`sameWorktree: false`) lanes —
 * overlap in their edited files (`sharedFiles`) or in files that import them (`sharedDependents`).
 */
export function computeCrossLaneOverlaps(
  session: CrossLaneSessionDescriptor | RunState,
  peerSessions: Iterable<CrossLaneSessionDescriptor | RunState>,
  mapOrDependents?: ReverseImportGraph,
): CrossLaneOverlap[] {
  const sessionA = normalizeLaneSession(session);
  if (!sessionA.mainRoot) return [];

  const dependentsOf = buildDependentsLookup(mapOrDependents);
  const depsA = new Set<string>();
  for (const file of sessionA.editedFiles) {
    for (const dep of dependentsOf(file)) {
      depsA.add(dep);
    }
  }

  const overlaps: CrossLaneOverlap[] = [];
  for (const peerInput of peerSessions) {
    const sessionB = normalizeLaneSession(peerInput);
    if (!sessionB.sessionId || sessionB.sessionId === sessionA.sessionId) continue;
    if (!sessionB.mainRoot || sessionB.mainRoot !== sessionA.mainRoot) continue;

    const sameWorktree = Boolean(
      sessionA.worktreeRoot &&
        sessionB.worktreeRoot &&
        sessionA.worktreeRoot === sessionB.worktreeRoot,
    );

    const sharedFiles = [...sessionA.editedFiles].filter((f) => sessionB.editedFiles.has(f)).sort();

    const depsB = new Set<string>();
    for (const file of sessionB.editedFiles) {
      for (const dep of dependentsOf(file)) {
        depsB.add(dep);
      }
    }

    const candidateDeps = new Set<string>([...depsA, ...depsB]);
    const sharedDependents = [...candidateDeps]
      .filter(
        (d) =>
          !sharedFiles.includes(d) &&
          ((depsA.has(d) && (depsB.has(d) || sessionB.editedFiles.has(d))) ||
            (depsB.has(d) && sessionA.editedFiles.has(d))),
      )
      .sort();

    if (sharedFiles.length === 0 && sharedDependents.length === 0) continue;

    overlaps.push({
      sessionId: sessionB.sessionId,
      ...(sessionB.sessionTitle !== undefined ? { sessionTitle: sessionB.sessionTitle } : {}),
      ...(sessionB.status !== undefined ? { status: sessionB.status } : {}),
      sameWorktree,
      ...(sessionB.worktreeRoot !== undefined ? { worktreeRoot: sessionB.worktreeRoot } : {}),
      ...(sessionB.worktreeName !== undefined ? { worktreeName: sessionB.worktreeName } : {}),
      ...(sessionB.branch !== undefined ? { branch: sessionB.branch } : {}),
      sharedFiles,
      sharedDependents,
    });
  }

  return overlaps;
}

function peerFilesVerifiedAfter(
  peerState: RunState | undefined,
  peerWorktreeRoot: string | undefined,
  peerMainRoot: string | undefined,
  sharedFiles: readonly string[],
): { verifiedAfter?: boolean; latestChangeAt?: string } {
  if (!peerState || sharedFiles.length === 0) return {};
  const sharedSet = new Set(sharedFiles);
  const matchedStates = Object.values(peerState.files).filter((fs) => {
    const loc = ownEntry(peerState.fileLocations, fs.path);
    const fileRoot = loc?.root ?? peerWorktreeRoot;
    const fileMain = loc ? repositoryOf(loc) : peerMainRoot;
    const rel = loc?.path ?? normalizeRelativeFile(fs.path, fileRoot, fileMain);
    return sharedSet.has(rel);
  });
  if (matchedStates.length === 0) return {};

  let latestChangeAt: string | undefined;
  let allVerified = true;
  const judged = judgeSession(peerState);
  for (const fs of matchedStates) {
    if (!latestChangeAt || fs.lastChangedAt > latestChangeAt) {
      latestChangeAt = fs.lastChangedAt;
    }
    if (!judged.covered.has(fs.path)) allVerified = false;
  }

  return {
    verifiedAfter: allVerified,
    ...(latestChangeAt ? { latestChangeAt } : {}),
  };
}

/**
 * Deterministic causal replacement for naive calendar `recheckDate`s. Evaluates whether a
 * session's workspace state has an active concurrent edit collision, was superseded by a later
 * session's edits, drifted behind repository HEAD, remains uncommitted, or stands current.
 */
export function computeSessionFreshness(
  sessionState: RunState,
  peerSessions: Iterable<FreshnessPeerInput> = [],
  latestRepoHeadOrOptions?: string | ComputeSessionFreshnessOptions,
  mapOrDependents?: ReverseImportGraph,
): SessionFreshness {
  const opts: ComputeSessionFreshnessOptions =
    typeof latestRepoHeadOrOptions === 'string'
      ? { latestRepoHead: latestRepoHeadOrOptions, ...(mapOrDependents ? { mapOrDependents } : {}) }
      : {
          ...(latestRepoHeadOrOptions ?? {}),
          ...(mapOrDependents && !latestRepoHeadOrOptions?.mapOrDependents
            ? { mapOrDependents }
            : {}),
        };

  const latestRepoHead = opts.latestRepoHead;
  const graph = opts.mapOrDependents;
  const clockNow = opts.now;

  const sessionStatus: SessionStatus =
    clockNow !== undefined
      ? resolveSessionStatus(sessionState.status, sessionState.lastEventAt, clockNow)
      : sessionState.status;

  const anchorHead =
    sessionState.git.atTurnEnd?.head ??
    sessionState.git.commits.at(-1)?.sha ??
    sessionState.git.head;

  const headFields = {
    ...(anchorHead ? { anchoredHead: anchorHead } : {}),
    ...(latestRepoHead ? { currentHead: latestRepoHead } : {}),
  };

  const selfLane = normalizeLaneSession(sessionState);
  const normalizedPeers: Array<{
    descriptor: CrossLaneSessionDescriptor;
    lane: NormalizedLaneSession;
    state: RunState | undefined;
    summary: SessionSummary | undefined;
  }> = [];

  for (const rawPeer of peerSessions) {
    const descriptor: CrossLaneSessionDescriptor = isRunState(rawPeer)
      ? { state: rawPeer }
      : (rawPeer as CrossLaneSessionDescriptor);
    const lane = normalizeLaneSession(descriptor);
    if (!lane.sessionId || lane.sessionId === selfLane.sessionId) continue;
    const rawStatus = lane.status;
    const resolvedStatus =
      rawStatus !== undefined && clockNow !== undefined
        ? resolveSessionStatus(rawStatus, lane.lastEventAt, clockNow)
        : rawStatus;
    const enrichedLane: NormalizedLaneSession = {
      ...lane,
      ...(resolvedStatus !== undefined ? { status: resolvedStatus } : {}),
    };
    const enrichedDescriptor: CrossLaneSessionDescriptor = {
      ...descriptor,
      sessionId: enrichedLane.sessionId,
      ...(enrichedLane.sessionTitle !== undefined
        ? { sessionTitle: enrichedLane.sessionTitle }
        : {}),
      ...(resolvedStatus !== undefined ? { status: resolvedStatus } : {}),
      ...(enrichedLane.mainRoot !== undefined ? { mainRoot: enrichedLane.mainRoot } : {}),
      ...(enrichedLane.worktreeRoot !== undefined
        ? { worktreeRoot: enrichedLane.worktreeRoot }
        : {}),
      ...(enrichedLane.worktreeName !== undefined
        ? { worktreeName: enrichedLane.worktreeName }
        : {}),
      ...(enrichedLane.branch !== undefined ? { branch: enrichedLane.branch } : {}),
      editedFiles: enrichedLane.editedFiles,
    };
    normalizedPeers.push({
      descriptor: enrichedDescriptor,
      lane: enrichedLane,
      state: descriptor.state,
      summary: descriptor.summary,
    });
  }

  // 1. Concurrent collision: active (`working` or `waiting`) peer sessions in the same `mainRoot`
  //    overlapping on `sharedFiles` or `sharedDependents`.
  if (selfLane.mainRoot && selfLane.editedFiles.size > 0) {
    const activePeerDescriptors = normalizedPeers
      .filter((p) => p.lane.status === 'working' || p.lane.status === 'waiting')
      .map((p) => p.descriptor);

    if (activePeerDescriptors.length > 0) {
      const activeOverlaps = computeCrossLaneOverlaps(sessionState, activePeerDescriptors, graph);
      if (activeOverlaps.length > 0) {
        const concurrentCollisions: ConcurrentCollisionRef[] = activeOverlaps.map((o) => ({
          sessionId: o.sessionId,
          ...(o.sessionTitle !== undefined ? { sessionTitle: o.sessionTitle } : {}),
          ...(o.status !== undefined ? { status: o.status } : {}),
          sameWorktree: Boolean(o.sameWorktree),
          ...(o.worktreeRoot !== undefined ? { worktreeRoot: o.worktreeRoot } : {}),
          ...(o.worktreeName !== undefined ? { worktreeName: o.worktreeName } : {}),
          ...(o.branch !== undefined ? { branch: o.branch } : {}),
          sharedFiles: o.sharedFiles,
          sharedDependents: o.sharedDependents,
        }));

        const directFileSet = new Set(concurrentCollisions.flatMap((c) => c.sharedFiles));
        const depFileSet = new Set(concurrentCollisions.flatMap((c) => c.sharedDependents));
        const sessionNoun = concurrentCollisions.length === 1 ? 'session' : 'sessions';
        const summary =
          directFileSet.size > 0
            ? `Concurrent edit collision with ${concurrentCollisions.length} active ${sessionNoun} on ${directFileSet.size} ${directFileSet.size === 1 ? 'file' : 'files'}`
            : `Concurrent blast-radius collision with ${concurrentCollisions.length} active ${sessionNoun} on ${depFileSet.size} dependent ${depFileSet.size === 1 ? 'file' : 'files'}`;

        return {
          state: 'concurrent-collision',
          epistemic: directFileSet.size > 0 ? 'observed' : 'inferred',
          summary,
          ...headFields,
          concurrentCollisions,
        };
      }
    }
  }

  // 2. Superseded by session: peer sessions in the same `mainRoot` with `lastEventAt > sessionState.lastEventAt`
  //    that modified files `sessionState` edited.
  const selfLastAt = sessionState.lastEventAt ?? sessionState.endedAt ?? sessionState.startedAt;
  if (selfLane.mainRoot && selfLane.editedFiles.size > 0 && selfLastAt) {
    const supersedingSessions: SupersedingSessionRef[] = [];
    for (const peer of normalizedPeers) {
      if (!peer.lane.mainRoot || peer.lane.mainRoot !== selfLane.mainRoot) continue;
      if (!peer.lane.lastEventAt || peer.lane.lastEventAt <= selfLastAt) continue;

      const sharedFiles = [...selfLane.editedFiles]
        .filter((f) => peer.lane.editedFiles.has(f))
        .sort();
      if (sharedFiles.length === 0) continue;

      const verificationMeta = peerFilesVerifiedAfter(
        peer.state,
        peer.lane.worktreeRoot,
        peer.lane.mainRoot,
        sharedFiles,
      );

      supersedingSessions.push({
        sessionId: peer.lane.sessionId,
        ...(peer.lane.sessionTitle !== undefined ? { sessionTitle: peer.lane.sessionTitle } : {}),
        ...(peer.lane.status !== undefined ? { status: peer.lane.status } : {}),
        sharedFiles,
        ...(verificationMeta.verifiedAfter !== undefined
          ? { verifiedAfter: verificationMeta.verifiedAfter }
          : {}),
        ...(verificationMeta.latestChangeAt !== undefined
          ? { latestChangeAt: verificationMeta.latestChangeAt }
          : {}),
      });
    }

    if (supersedingSessions.length > 0) {
      const supersededFileSet = new Set(supersedingSessions.flatMap((s) => s.sharedFiles));
      const totalEdited = selfLane.editedFiles.size;
      const fileNoun = totalEdited === 1 ? 'file' : 'files';
      const verb = supersededFileSet.size === 1 ? 'was' : 'were';
      const sessionNoun = supersedingSessions.length === 1 ? 'session' : 'sessions';
      return {
        state: 'superseded-by-session',
        epistemic: 'observed',
        summary: `${supersededFileSet.size} of ${totalEdited} edited ${fileNoun} ${verb} modified in ${supersedingSessions.length} later ${sessionNoun}`,
        ...headFields,
        supersedingSessions,
      };
    }
  }

  // 3. Head drifted: session is not `working`/`waiting`, `anchorHead` is known, `latestRepoHead`
  //    is known and differs, and not superseded by a tracked session.
  if (
    sessionStatus !== 'working' &&
    sessionStatus !== 'waiting' &&
    anchorHead &&
    latestRepoHead &&
    latestRepoHead !== anchorHead
  ) {
    return {
      state: 'head-drifted',
      epistemic: 'observed',
      summary: 'Repository HEAD moved since this session ended',
      anchoredHead: anchorHead,
      currentHead: latestRepoHead,
    };
  }

  // 4. Uncommitted: session `status === 'ended'` (or `idle`), edited files exist, and zero git commits recorded.
  if (
    (sessionStatus === 'ended' || sessionStatus === 'idle') &&
    Object.keys(sessionState.files).length > 0 &&
    sessionState.git.commits.length === 0
  ) {
    return {
      state: 'uncommitted',
      epistemic: 'observed',
      summary: 'Changes have no recorded git commit in this session',
      ...headFields,
    };
  }

  // 5. Current: no superseding edits observed across tracked sessions.
  return {
    state: 'current',
    epistemic: 'observed',
    summary: 'No superseding edits observed across tracked sessions',
    ...headFields,
  };
}

export function computeSessionLinks(
  input: Parameters<typeof linkExecution>[0] & {
    session?: CrossLaneSessionDescriptor | RunState;
    peerSessions?: Iterable<CrossLaneSessionDescriptor | RunState>;
    projectMap?: ReverseImportGraph;
    latestRepoHead?: string;
  },
): SessionLinks {
  const linked = linkExecution(input);
  if (!input.session && !input.peerSessions) {
    return linked;
  }
  let graph = input.projectMap;
  if (!graph) {
    for (const res of input.repositories.values()) {
      if (res.status === 'mapped') {
        graph = res.map;
        break;
      }
    }
  }
  const crossLaneOverlaps =
    input.session && input.peerSessions
      ? computeCrossLaneOverlaps(input.session, input.peerSessions, graph)
      : [];
  const runState = input.session
    ? isRunState(input.session)
      ? input.session
      : input.session.state
    : undefined;
  const freshness = runState
    ? computeSessionFreshness(runState, input.peerSessions ?? [], {
        ...(input.latestRepoHead ? { latestRepoHead: input.latestRepoHead } : {}),
        ...(graph ? { mapOrDependents: graph } : {}),
      })
    : undefined;

  return {
    ...linked,
    ...(crossLaneOverlaps.length > 0 ? { crossLaneOverlaps } : {}),
    ...(freshness ? { freshness } : {}),
  };
}
