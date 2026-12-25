import {
  besideChecks,
  besidePass,
  checkableFiles,
  countOfFiles,
  type FileRow,
  isCodeCoveringMethod,
  type NothingToCheck,
  nothingToCheck,
  openFailures,
  type SessionView,
  type VerificationRow,
} from '@salidium/core';
import type { SessionStatus, SessionSummary } from '@salidium/protocol';
import {
  basename,
  cleanSessionTitle,
  commonDir,
  dayAndTime,
  dirname,
  shortHome,
  shortPath,
} from './format.ts';
import { fileVerificationBadge } from './outcome.ts';

const SYNTHETIC_OR_PLACEHOLDER_MODEL = /^(?:<[^>]+>|synthetic|unknown|none|null|undefined|n\/a)$/i;

/** The directories a system clears by itself, up to where one program's files begin. */
const TEMP_ROOT_PATTERNS: ReadonlyArray<RegExp> = [
  /^\/(?:private\/)?tmp(?:\/|$)/i,
  /^\/(?:private\/)?var\/folders(?:\/[^/]+\/[^/]+\/T)?(?:\/|$)/i,
  /^[A-Za-z]:\/(?:Users\/[^/]+\/AppData\/Local\/Temp|Windows\/Temp)(?:\/|$)/i,
];

const NOISE_PATH_PATTERNS: ReadonlyArray<RegExp> = [
  /\/\.claude\/projects\/[^/]+\/memory(?:\/|$)/i,
  /\/\.claude\/(?:plans|todos)(?:\/|$)/i,
  /\/\.claude\/projects\/[^/]+\/(?:subagents|tool-results)(?:\/|$)/i,
  /\/\.codex\/sessions(?:\/|$)/i,
  /\/\.gemini\/antigravity\/brain(?:\/|$)/i,
];

function normalizePath(path: string): string {
  return path.replaceAll('\\', '/');
}

/**
 * Filters raw sentinel model placeholders (for example `<synthetic>` or `unknown`)
 * so internal harness markers never leak into the masthead, sidebar, or overview.
 */
export function cleanModelLabel(model: string | null | undefined): string | undefined {
  if (!model) return undefined;
  const trimmed = model.trim();
  if (!trimmed) return undefined;
  if (SYNTHETIC_OR_PLACEHOLDER_MODEL.test(trimmed)) return undefined;
  return trimmed;
}

/**
 * Identifies ephemeral scratch paths (`/private/tmp`, `/tmp`, `/var/folders`) and agent
 * memory/plan directories (`~/.claude/projects/.../memory`) that should not pollute
 * repository coverage counts or masthead workspace identity.
 *
 * `root` is where the session worked. When that is itself a directory below a temporary one, such
 * as a clone in `/tmp/fix`, the files in it are the work and not scratch.
 */
export function isNoisePath(path: string | null | undefined, root?: string): boolean {
  if (!path) return false;
  const normalized = normalizePath(path.trim());
  if (!normalized) return false;
  if (NOISE_PATH_PATTERNS.some((pattern) => pattern.test(normalized))) return true;
  return (
    TEMP_ROOT_PATTERNS.some((pattern) => pattern.test(normalized)) &&
    !isInsideTempRoot(normalized, root)
  );
}

function isInsideTempRoot(path: string, root: string | undefined): boolean {
  // macOS reaches one directory as both `/tmp` and `/private/tmp`.
  const plain = (value: string) =>
    normalizePath(value.trim())
      .replace(/^\/private(?=\/(?:tmp|var)\/)/i, '')
      .replace(/\/+$/, '');
  const base = plain(root ?? '');
  const below = TEMP_ROOT_PATTERNS.some((pattern) => {
    const prefix = pattern.exec(base)?.[0];
    return prefix !== undefined && base.length > prefix.length;
  });
  return below && plain(path).startsWith(`${base}/`);
}

/**
 * Splits observed files into primary repository files and ephemeral scratch/memory files.
 */
export function partitionFiles<T extends { path: string }>(
  files: ReadonlyArray<T>,
  root?: string,
): { repoFiles: T[]; noiseFiles: T[] } {
  const repoFiles: T[] = [];
  const noiseFiles: T[] = [];
  for (const file of files) {
    if (isNoisePath(file.path, root)) noiseFiles.push(file);
    else repoFiles.push(file);
  }
  return { repoFiles, noiseFiles };
}

/**
 * Splits a relative or absolute file path into a prominent filename and quiet parent folder
 * so lists and check rows never burst horizontally on deeply nested paths.
 */
export function splitDisplayPath(
  path: string,
  cwd?: string,
): { name: string; dir: string; full: string } {
  const full = shortHome(normalizePath(path));
  const relative = shortHome(shortPath(path, cwd));
  const name = basename(relative) || basename(full) || full;
  const rawDir = dirname(relative);
  const dir = rawDir === '.' ? '' : rawDir;
  return { name, dir, full };
}

/**
 * Resolves a clean display workspace label for the masthead. When the agent's working
 * directory is a scratch path such as `/private/tmp`, falls back to the edited repository
 * root when one exists, or displays `Temporary workspace` with the raw path in the tooltip.
 */
export function resolveWorkspaceDisplay(
  cwd: string | undefined,
  repoFiles?: ReadonlyArray<{ path: string }>,
): { name: string; shortFull: string; fullPath: string; isTemporary: boolean } {
  const raw = cwd?.trim() ?? '';
  if (!raw) {
    return { name: 'Workspace', shortFull: '', fullPath: '', isTemporary: false };
  }
  if (!isNoisePath(raw)) {
    const shortFull = shortHome(normalizePath(raw));
    const name = basename(shortFull) || shortFull;
    return { name, shortFull, fullPath: raw, isTemporary: false };
  }

  if (repoFiles && repoFiles.length > 0) {
    const paths = repoFiles.map((f) => normalizePath(f.path));
    const shared =
      paths.length === 1 ? dirname(paths[0] ?? '') : commonDir(paths).replace(/\/+$/, '');
    if (shared && !isNoisePath(shared)) {
      const shortShared = shortHome(shared);
      return {
        name: basename(shortShared) || shortShared,
        shortFull: shortShared,
        fullPath: shared,
        isTemporary: false,
      };
    }
  }

  return {
    name: 'Temporary workspace',
    shortFull: shortHome(normalizePath(raw)),
    fullPath: raw,
    isTemporary: true,
  };
}

export type VerificationTruthKind =
  | 'failing'
  | 'unverified-after-check'
  | 'unread-checks'
  | 'unchecked-edits'
  | 'static-only'
  | 'verified'
  | 'nothing-to-check'
  | 'read-only';

export interface VerificationTruth {
  kind: VerificationTruthKind;
  tone: 'good' | 'warn' | 'bad' | 'neutral';
  headline: string;
  sentence: string;
  repoTotal: number;
  repoVerified: number;
  repoUnverified: number;
  /** The checks that still fail, newest first. */
  failingRuns: VerificationRow[];
  passingRuns: VerificationRow[];
}

/**
 * What the number on the Checks tab counts: failing runs, unchecked files, and open warnings. The
 * warning that files are unchecked is the same fact as those files, so it does not count again.
 */
export function attentionCount(view: SessionView, failing: number, unverified: number): number {
  const warnings = view.review.groups.filter(
    (g) => g.severity !== 'info' && !(g.rule === 'changes-unverified' && unverified > 0),
  ).length;
  return failing + unverified + warnings;
}

/**
 * Why files count as unchecked, in the words of core. A sentence that counts files is left out when
 * the page counts fewer of them, because it leaves scratch files out.
 */
export function uncoveredReason(view: SessionView, shown: number): string | undefined {
  const reason = view.verified.uncoveredBecause;
  const counts = /^\d+ files? /.test(reason ?? '');
  return counts && view.verified.unverifiedFiles.length !== shown ? undefined : reason;
}

export const NO_EDITS_RECORDED = 'No edits recorded';
const DOCUMENTS_CHANGED = 'Documents changed';

/** What a session is called where no check has to cover any of the changed files. */
export const NOTHING_TO_CHECK: Record<NothingToCheck['known'], string> = {
  only: 'No check needed',
  documents: DOCUMENTS_CHANGED,
  none: NO_EDITS_RECORDED,
};

/**
 * How many percent of the files a passing check covers. Nothing while a check fails: "100%" and a
 * full bar would read as all being well. Rounded down, so that 100 means every file.
 */
export function coveragePercent(
  view: Pick<SessionView, 'verified'>,
  covered: number,
  total: number,
): number | undefined {
  if (total === 0 || openFailures(view.verified.runs).length > 0) return undefined;
  return Math.floor((covered / total) * 100);
}

/**
 * Single truthful verification assessment shared across Brief prose, Checks, and Dock
 * guidance. Prevents contradictory text such as claiming checks passed after edits when
 * modified repository files remain unverified.
 */
export function summarizeVerificationTruth(
  view: SessionView,
  repoFiles?: ReadonlyArray<FileRow>,
): VerificationTruth {
  const changed = repoFiles ?? partitionFiles(view.changes.files).repoFiles;
  const files = checkableFiles(changed);
  const verifiedFiles = files.filter((f) => f.verifiedAfter);
  const unverifiedFiles = files.filter((f) => !f.verifiedAfter);
  const failingRuns = openFailures(view.verified.runs);
  const passingRuns = view.verified.runs.filter((r) => r.outcome === 'pass');
  const { atLeast } = view.changes;
  const noun = files.length === 1 ? 'file' : 'files';
  const inTotal = `${atLeast ? 'at least ' : ''}${files.length} edited ${noun}`;
  const beside = besideChecks(changed);
  const covered = beside
    ? `${files.length} of ${atLeast ? 'at least ' : ''}${changed.length} edited files`
    : `${files.length}${atLeast ? ' known' : ''} edited ${noun}`;
  // The sentence speaks of several checks, so "this check" would point at none of them.
  const behind = besidePass(view, changed)?.replace(
    'after this check',
    'after the last passing check',
  );
  const staticOnly =
    verifiedFiles.length > 0 &&
    verifiedFiles.every((f) => fileVerificationBadge(f).kind === 'static-check');

  if (failingRuns.length > 0) {
    const [latestFail] = failingRuns;
    const failLabel = latestFail?.label || latestFail?.method || 'A check';
    return {
      kind: 'failing',
      tone: 'bad',
      headline: `${failingRuns.length} ${failingRuns.length === 1 ? 'check' : 'checks'} failing`,
      sentence: `${failLabel}${/\bfailed\b/.test(failLabel) ? '' : ' failed in this session'}.`,
      repoTotal: files.length,
      repoVerified: verifiedFiles.length,
      repoUnverified: unverifiedFiles.length,
      failingRuns,
      passingRuns,
    };
  }

  const unneeded = nothingToCheck(changed, view.changes);
  if (unneeded)
    return {
      kind: 'nothing-to-check',
      tone: 'neutral',
      headline: NOTHING_TO_CHECK[unneeded.known],
      sentence: unneeded.because,
      repoTotal: 0,
      repoVerified: 0,
      repoUnverified: 0,
      failingRuns,
      passingRuns,
    };

  if (files.length === 0) {
    // Commands may have changed files without a record, so this is no session that only read.
    const { unrecorded } = view.changes;
    if (passingRuns.length > 0) {
      return {
        kind: 'read-only',
        tone: 'good',
        headline: `${unrecorded ? NO_EDITS_RECORDED : 'Read-only'}, checks passed`,
        sentence: `${unrecorded ?? 'No repository files were edited;'} ${passingRuns.length} ${passingRuns.length === 1 ? 'check' : 'checks'} ran and passed.`,
        repoTotal: 0,
        repoVerified: 0,
        repoUnverified: 0,
        failingRuns,
        passingRuns,
      };
    }
    return {
      kind: 'read-only',
      tone: 'neutral',
      headline: unrecorded ? NO_EDITS_RECORDED : 'Read-only session',
      sentence: unrecorded ?? 'No repository files were edited in this session.',
      repoTotal: 0,
      repoVerified: 0,
      repoUnverified: 0,
      failingRuns,
      passingRuns,
    };
  }

  if (unverifiedFiles.length > 0 && view.verified.runs.length > 0) {
    const reason = uncoveredReason(view, unverifiedFiles.length);
    return {
      kind: passingRuns.length > 0 ? 'unverified-after-check' : 'unread-checks',
      tone: 'warn',
      headline: `${unverifiedFiles.length} of ${inTotal} unchecked`,
      sentence:
        reason ?? `${unverifiedFiles.length} of ${inTotal} changed after the last passing check.`,
      repoTotal: files.length,
      repoVerified: verifiedFiles.length,
      repoUnverified: unverifiedFiles.length,
      failingRuns,
      passingRuns,
    };
  }

  if (unverifiedFiles.length > 0) {
    return {
      kind: 'unchecked-edits',
      tone: 'warn',
      headline: `No check recorded after the ${files.length === 1 ? 'edit' : 'edits'}`,
      sentence: `No test or build run is recorded after editing ${countOfFiles(files.length, atLeast)}.`,
      repoTotal: files.length,
      repoVerified: verifiedFiles.length,
      repoUnverified: unverifiedFiles.length,
      failingRuns,
      passingRuns,
    };
  }

  if (staticOnly) {
    return {
      kind: 'static-only',
      tone: 'neutral',
      headline: 'Static checks passed',
      sentence: `Static checks passed across ${covered}; no test run is recorded after the last edit.${behind ? ` ${behind}` : ''}`,
      repoTotal: files.length,
      repoVerified: verifiedFiles.length,
      repoUnverified: 0,
      failingRuns,
      passingRuns,
    };
  }

  return {
    kind: 'verified',
    tone: 'good',
    headline: beside ? 'All files that need a check verified' : `All ${covered} verified`,
    sentence: beside
      ? `Passing checks covered ${covered}. ${behind}`
      : behind
        ? `Passing checks covered all ${covered} after the last recorded edit. ${behind}`
        : `Passing checks covered all ${covered} after the last edit.`,
    repoTotal: files.length,
    repoVerified: verifiedFiles.length,
    repoUnverified: 0,
    failingRuns,
    passingRuns,
  };
}

/** Threshold beyond which a `working` status with no events is treated as stale/idle. */
export const LIVE_WORKING_WINDOW_MS = 30 * 60_000;
const LIVE_WAITING_WINDOW_MS = 24 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const WEEK_MS = 7 * DAY_MS;

function sessionTimestampMs(s: SessionSummary): number {
  const ts = Date.parse(s.lastEventAt ?? s.startedAt ?? '');
  return Number.isFinite(ts) ? ts : 0;
}

/**
 * Recency-gated session status so 30-day-old background sessions whose process exited
 * without an explicit end event never display a live green dot or hijack the Active list.
 */
export function effectiveSessionStatus(s: SessionSummary, now: number): SessionStatus {
  const ts = sessionTimestampMs(s);
  if (s.status === 'working') {
    return ts > 0 && now - ts < LIVE_WORKING_WINDOW_MS ? 'working' : 'idle';
  }
  if (s.status === 'waiting') {
    return ts > 0 && now - ts < LIVE_WAITING_WINDOW_MS ? 'waiting' : 'idle';
  }
  return s.status;
}

export function isSessionLive(s: SessionSummary, now: number): boolean {
  const eff = effectiveSessionStatus(s, now);
  return eff === 'working' || eff === 'waiting';
}

const EPHEMERAL_PROJECT_NAME = /^(?:scratch-\d{4}-\d{2}-\d{2}.*|[a-z]|(?:tmp|temp)(?:[-_.].*)?)$/i;

/**
 * Identifies throwaway/sandbox folders (`scratch-2026-...`, single-letter fixture dirs `a`..`f`,
 * `tmp-1`, etc.) so they group quietly under `Scratch & temp` instead of cluttering real projects.
 */
export function isEphemeralProjectName(name: string): boolean {
  return EPHEMERAL_PROJECT_NAME.test(name.trim());
}

/**
 * Extracts a clean workspace/project name for sidebar grouping, skipping scratch/temp paths
 * and stripping `.claude/worktrees/<lane>` suffixes when repoRoot is missing.
 */
export function resolveSessionProject(s: SessionSummary): string {
  const candidates = [s.repoRoot, s.cwd];
  for (const raw of candidates) {
    if (!raw) continue;
    const normalized = normalizePath(raw.trim()).replace(/\/+$/, '');
    if (!normalized || isNoisePath(normalized)) continue;
    const withoutWorktree = normalized.replace(/\/\.claude\/worktrees\/[^/]+.*$/i, '');
    const name = basename(withoutWorktree);
    if (name && name !== '.' && name !== '/') {
      return isEphemeralProjectName(name) ? 'Scratch & temp' : name;
    }
  }
  return 'Other';
}

const BOILERPLATE_BACKGROUND = /^background\b(?:\s*\([^)]*\)|\s+task|\s+agent|\s+worker)?[:\s-]*/i;
const RAW_PATH_ACTION =
  /^(read|inspect|open|check|review|edit|update|fix|run)\s+((?:\/(?:Users|home|private|var|tmp)|~)\/[^\s]+)/i;
const SCRATCH_STAMP = /^scratch-(\d{4}-\d{2}-\d{2})(?:-(.+))?$/i;
const RAW_URL_TITLE = /^https?:\/\/(?:www\.)?([^/\s]+)/i;
const RAW_ATTACHED_TITLE = /^\[(image|audio)(?:\s*#?\d+)?\]$/i;

function formatFilesCount(counts: SessionSummary['counts']): string {
  return countOfFiles(counts.filesChanged, counts.filesAtLeast);
}

/**
 * What to call another session the report points at. Its title comes along only when the provider
 * gave it one, so the list knows more: there the first request stands in for a title. A session that
 * recorded no request is told apart by when it began.
 */
export function peerSessionLabel(
  peer: { sessionId: string; sessionTitle?: string },
  listed?: Pick<SessionSummary, 'title' | 'startedAt'>,
): string {
  const title = [peer.sessionTitle, listed?.title].find(
    (raw) => cleanSessionTitle(raw) !== 'Untitled session',
  );
  if (title) return cleanSessionTitle(title);
  const began = dayAndTime(listed?.startedAt);
  if (began) return `Started ${began}`;
  return `Session ${peer.sessionId.slice(peer.sessionId.indexOf(':') + 1).slice(0, 8)}`;
}

/**
 * Resolves a distinct, human-scannable sidebar title and optional context subtitle.
 * Avoids repeating the parent project name inside project folders, condenses raw paths/URLs,
 * and promotes worktree/lane names above "Background (from th..." boilerplate.
 */
export function resolveSidebarTitle(
  s: SessionSummary,
  isEmptyRow = false,
  opts: { insideProjectGroup?: boolean } = {},
): { title: string; subtitle?: string; rawTitle: string } {
  const { insideProjectGroup = false } = opts;
  const project = resolveSessionProject(s);
  const worktree = s.worktree?.branch || s.worktree?.name || undefined;
  const isDistinctWorktree = Boolean(worktree && !/^(?:main|master|head)$/i.test(worktree.trim()));
  const cleaned = cleanSessionTitle(s.title);
  const hasRealTitle = Boolean(s.title?.trim()) && cleaned !== 'Untitled session';
  const rawTitle = hasRealTitle ? cleaned : worktree || project || s.providerSessionId.slice(0, 8);

  if (isEmptyRow) {
    return {
      title: worktree || s.providerSessionId.slice(0, 8),
      rawTitle,
    };
  }

  if (hasRealTitle && /^background\b/i.test(cleaned)) {
    const remainder = cleaned.replace(BOILERPLATE_BACKGROUND, '').trim();
    if (isDistinctWorktree && worktree) {
      return {
        title: worktree,
        subtitle: 'background',
        rawTitle: cleaned,
      };
    }
    if (remainder.length >= 6 && !/^from\s+the\b/i.test(remainder)) {
      return {
        title: remainder,
        subtitle: worktree || 'background',
        rawTitle: cleaned,
      };
    }
    return {
      title: insideProjectGroup
        ? s.counts.filesChanged > 0
          ? `Background · ${formatFilesCount(s.counts)}`
          : 'Background task'
        : worktree || `${project} background`,
      subtitle: insideProjectGroup ? undefined : 'background',
      rawTitle: cleaned,
    };
  }

  if (hasRealTitle) {
    const attached = RAW_ATTACHED_TITLE.exec(cleaned)?.[1]?.toLowerCase();
    if (attached) {
      const title = attached === 'audio' ? 'Audio prompt' : 'Image prompt';
      return {
        title: s.counts.filesChanged > 0 ? `${title} · ${formatFilesCount(s.counts)}` : title,
        subtitle: isDistinctWorktree ? worktree : undefined,
        rawTitle: cleaned,
      };
    }

    const urlMatch = RAW_URL_TITLE.exec(cleaned);
    if (urlMatch?.[1]) {
      return {
        title: `Shared ${urlMatch[1]} link`,
        subtitle: isDistinctWorktree ? worktree : undefined,
        rawTitle: cleaned,
      };
    }

    const pathMatch = RAW_PATH_ACTION.exec(cleaned);
    if (pathMatch) {
      const verb = pathMatch[1] ?? 'Read';
      const filePart = basename(pathMatch[2] ?? '') || pathMatch[2] || '';
      const rest = cleaned.slice(pathMatch[0].length).trim();
      const condensed = `${verb} ${filePart}${rest ? ` ${rest}` : ''}`.trim();
      if (isDistinctWorktree && worktree) {
        return {
          title: condensed,
          subtitle: worktree,
          rawTitle: cleaned,
        };
      }
      return {
        title: condensed,
        rawTitle: cleaned,
      };
    }

    const scratchMatch = SCRATCH_STAMP.exec(cleaned);
    if (scratchMatch && isDistinctWorktree && worktree) {
      return {
        title: worktree,
        subtitle: `scratch ${scratchMatch[1]}`,
        rawTitle: cleaned,
      };
    }

    // Avoid repeating the parent folder name verbatim inside its own project group.
    if (insideProjectGroup && cleaned.toLowerCase() === project.toLowerCase()) {
      return {
        title:
          isDistinctWorktree && worktree
            ? worktree
            : s.counts.filesChanged > 0
              ? `Edited ${formatFilesCount(s.counts)}`
              : s.counts.turns > 0
                ? `${s.counts.turns} ${s.counts.turns === 1 ? 'turn' : 'turns'}`
                : 'Session',
        subtitle: isDistinctWorktree ? undefined : worktree,
        rawTitle: cleaned,
      };
    }

    return {
      title: cleaned,
      subtitle: worktree,
      rawTitle: cleaned,
    };
  }

  if (insideProjectGroup) {
    return {
      title:
        isDistinctWorktree && worktree
          ? worktree
          : s.counts.filesChanged > 0
            ? `Edited ${formatFilesCount(s.counts)}`
            : s.counts.turns > 0
              ? `${s.counts.turns} ${s.counts.turns === 1 ? 'turn' : 'turns'}`
              : 'Session',
      subtitle: isDistinctWorktree ? undefined : worktree,
      rawTitle,
    };
  }

  return {
    title:
      isDistinctWorktree && worktree
        ? worktree
        : project !== 'Other'
          ? project
          : 'Untitled session',
    subtitle: isDistinctWorktree ? undefined : worktree,
    rawTitle,
  };
}

/** Compact numeric formatter (`+65555` -> `+66k`, `+4254` -> `+4.3k`) so diffs never crush branch names. */
export function formatCompactCount(n: number): string {
  const abs = Math.abs(n);
  if (abs >= 10_000) return `${Math.round(abs / 1000)}k`;
  if (abs >= 1_000) return `${(abs / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  return String(abs);
}

/** Compact relative age (`now`, `5m`, `3h`, `5d`, `38d`) for clean right-aligned list columns. */
export function formatCompactAge(iso: string | undefined, now = Date.now()): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const sec = Math.max(0, Math.round((now - ts) / 1000));
  if (sec < 60) return 'now';
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.round(min / 60);
  if (hr < 48) return `${hr}h`;
  const days = Math.round(hr / 24);
  return `${days}d`;
}

export type SidebarGroupMode = 'project' | 'recent';
export type SidebarFilterKind = 'all' | 'active' | 'unchecked' | 'verified';

export type SidebarTrustKind =
  | 'working'
  | 'waiting'
  | 'verified'
  | 'failed'
  | 'unchecked'
  | 'readonly';

export interface ResolvedSidebarTrust {
  kind: SidebarTrustKind;
  label: string;
  /** The last check failed, also while the session still runs and `kind` says only that. */
  failing: boolean;
  warningGroups: number;
  warningSummary?: string;
}

/**
 * Resolves one clear, universal trust state for a sidebar row from `s.trust` (when populated
 * by the daemon) with graceful fallback for cached summaries written before `trust` existed.
 */
export function resolveSessionTrust(s: SessionSummary, now: number): ResolvedSidebarTrust {
  const effStatus = effectiveSessionStatus(s, now);
  const warningGroups = s.trust?.warningGroups ?? (s.counts.reviewOpen > 0 ? 1 : 0);
  const warningSummary = s.trust?.topWarning
    ? s.trust.topWarningCount && s.trust.topWarningCount > 1
      ? `${s.trust.topWarning} (${s.trust.topWarningCount}x)`
      : s.trust.topWarning
    : undefined;

  const failing = s.trust
    ? s.trust.state === 'failed'
    : s.lastVerification?.outcome === 'fail' || s.lastVerification?.outcome === 'partial';
  const rest = { failing, warningGroups, warningSummary };

  if (effStatus === 'working') {
    return { kind: 'working', label: failing ? 'Running, check failed' : 'Running', ...rest };
  }
  if (effStatus === 'waiting') {
    return {
      kind: 'waiting',
      label: failing ? 'Waiting for you, check failed' : 'Waiting for you',
      ...rest,
    };
  }

  if (s.trust) {
    switch (s.trust.state) {
      case 'failed':
        return { kind: 'failed', label: 'Check failed', ...rest };
      case 'verified':
        return { kind: 'verified', label: 'Verified', ...rest };
      case 'read-only':
        return {
          kind: 'readonly',
          label:
            s.counts.filesChanged === 0
              ? NO_EDITS_RECORDED
              : s.counts.filesAtLeast
                ? DOCUMENTS_CHANGED
                : 'Only documents changed',
          ...rest,
        };
      default:
        return { kind: 'unchecked', label: 'Unchecked', ...rest };
    }
  }

  if (failing) return { kind: 'failed', label: 'Check failed', ...rest };

  if (s.counts.filesChanged === 0) return { kind: 'readonly', label: NO_EDITS_RECORDED, ...rest };

  const verifiedPass =
    s.counts.reviewOpen === 0 &&
    s.lastVerification?.outcome === 'pass' &&
    (!s.lastVerification.method ||
      (isCodeCoveringMethod(s.lastVerification.method) && s.lastVerification.scope !== 'partial'));
  if (verifiedPass) {
    return { kind: 'verified', label: 'Verified', failing, warningGroups: 0 };
  }

  return { kind: 'unchecked', label: 'Unchecked', ...rest };
}

/** Edits nothing checked, or a check that failed. Edits of a session still at work do not count yet. */
export function needsCheck(s: SessionSummary, now: number): boolean {
  const trust = resolveSessionTrust(s, now);
  return trust.kind === 'unchecked' || trust.failing;
}

export interface SidebarGroup {
  key: string;
  title: string;
  kind: 'active' | 'project' | 'time';
  items: SessionSummary[];
}

export function groupSidebarSessions(
  sessions: ReadonlyArray<SessionSummary>,
  opts: { mode: SidebarGroupMode; filter: SidebarFilterKind; now: number },
): SidebarGroup[] {
  const { mode, filter, now } = opts;

  const filtered = sessions.filter((s) => {
    if (filter === 'active') return isSessionLive(s, now);
    if (filter === 'unchecked') return needsCheck(s, now);
    if (filter === 'verified') {
      return resolveSessionTrust(s, now).kind === 'verified';
    }
    return true;
  });

  const sorted = [...filtered].sort((a, b) => sessionTimestampMs(b) - sessionTimestampMs(a));
  const liveItems: SessionSummary[] = [];
  const rest: SessionSummary[] = [];
  for (const s of sorted) {
    if (isSessionLive(s, now)) liveItems.push(s);
    else rest.push(s);
  }

  const out: SidebarGroup[] = [];
  if (liveItems.length > 0) {
    out.push({ key: 'active', title: 'Active', kind: 'active', items: liveItems });
  }

  if (mode === 'project') {
    const byProject = new Map<string, SessionSummary[]>();
    for (const s of rest) {
      const project = resolveSessionProject(s);
      const list = byProject.get(project) ?? [];
      list.push(s);
      byProject.set(project, list);
    }
    const projectRank = (name: string) =>
      name === 'Other' ? 2 : name === 'Scratch & temp' ? 1 : 0;
    const projectEntries = [...byProject.entries()].sort(([nameA, listA], [nameB, listB]) => {
      const rankDiff = projectRank(nameA) - projectRank(nameB);
      if (rankDiff !== 0) return rankDiff;
      const tsA = listA[0] ? sessionTimestampMs(listA[0]) : 0;
      const tsB = listB[0] ? sessionTimestampMs(listB[0]) : 0;
      return tsB - tsA;
    });
    for (const [project, items] of projectEntries) {
      out.push({ key: `project:${project}`, title: project, kind: 'project', items });
    }
    return out;
  }

  const today: SessionSummary[] = [];
  const thisWeek: SessionSummary[] = [];
  const earlier: SessionSummary[] = [];
  for (const s of rest) {
    const age = Math.max(0, now - sessionTimestampMs(s));
    if (age < DAY_MS) today.push(s);
    else if (age < WEEK_MS) thisWeek.push(s);
    else earlier.push(s);
  }
  if (today.length > 0) out.push({ key: 'time:today', title: 'Today', kind: 'time', items: today });
  if (thisWeek.length > 0) {
    out.push({ key: 'time:week', title: 'This week', kind: 'time', items: thisWeek });
  }
  if (earlier.length > 0) {
    out.push({ key: 'time:earlier', title: 'Earlier', kind: 'time', items: earlier });
  }
  return out;
}
