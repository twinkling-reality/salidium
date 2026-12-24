import { isCodeCoveringMethod } from './deriveVerification.ts';
import { isWithinFolder, resolveFolder } from './folders.ts';

/**
 * The one judgment of what a session's checks show. The report, the session list, the brief, the
 * handoff, questions and the command line all read it, so they cannot disagree. It works on runs, not
 * on the session's state, because a screen only has the rows of a report.
 */

export interface JudgedRun {
  at: string;
  startedAt?: string;
  seq?: number;
  startSeq?: number;
  method: string;
  outcome: string;
  scope: string;
  command?: string;
  runner?: string;
  /** The one check inside `command` this run reports on, without its folder. */
  check?: string;
  /** Where it ran. Absent: not recorded. Null: the command names a place that cannot be read. */
  folder?: string | null;
}

export interface JudgedFile {
  path: string;
  lastChangedAt: string;
  lastChangeSeq?: number;
}

/** Earlier first. The time of the event decides, and its number only between equal times. */
export function compareRuns(
  a: Pick<JudgedRun, 'at' | 'seq'>,
  b: Pick<JudgedRun, 'at' | 'seq'>,
): number {
  if (a.at !== b.at) return a.at < b.at ? -1 : 1;
  return (a.seq ?? 0) - (b.seq ?? 0);
}

export function newestRun<T extends Pick<JudgedRun, 'at' | 'seq'>>(
  runs: readonly T[],
): T | undefined {
  let newest: T | undefined;
  for (const run of runs) if (!newest || compareRuns(run, newest) > 0) newest = run;
  return newest;
}

/** Whether a run is a full pass of a kind of check that can vouch for source code. */
export function isFullCodePass(run: Pick<JudgedRun, 'outcome' | 'scope' | 'method'>): boolean {
  return run.outcome === 'pass' && run.scope !== 'partial' && isCodeCoveringMethod(run.method);
}

/** A run that began before an edit did not see it, even when it ended after. */
export function beganAfter(run: JudgedRun, file: JudgedFile): boolean {
  const start = run.startedAt ?? run.at;
  if (start !== file.lastChangedAt) return start > file.lastChangedAt;
  const startSeq = run.startSeq ?? run.seq;
  return (
    startSeq === undefined || file.lastChangeSeq === undefined || startSeq > file.lastChangeSeq
  );
}

/** `base` is the folder a relative path is meant from: the session's own. */
export function coversFile(run: JudgedRun, file: JudgedFile, base?: string): boolean {
  if (!isFullCodePass(run) || !beganAfter(run, file)) return false;
  if (run.folder === undefined) return true;
  if (isScratchPath(file.path, base)) return true;
  if (run.folder === null) return false;
  const path = resolveFolder(base, file.path);
  return path === null || isWithinFolder(run.folder, path);
}

/**
 * Notes and scratch files outside the project: no check of the project could ever run there, so where
 * the check ran says nothing about them and only its time counts.
 */
function isScratchPath(path: string, base: string | undefined): boolean {
  if (!path.startsWith('/')) return false;
  if (base && isWithinFolder(base, path)) return false;
  return (
    /^(?:\/private)?\/(?:tmp|var\/folders|var\/tmp)\//.test(path) ||
    /\/\.(?:claude|codex)\/(?!worktrees\/)/.test(path)
  );
}

/** The full passes, newest first: what `coveringRun` looks through. */
export function fullCodePasses<T extends JudgedRun>(runs: readonly T[]): T[] {
  return runs.filter(isFullCodePass).sort((a, b) => compareRuns(b, a));
}

/**
 * The newest pass that covers the file, a test run before any other kind. It stops at the first pass
 * that ended before the file changed, so a long session with many runs stays cheap to judge.
 */
export function coveringRun<T extends JudgedRun>(
  passesNewestFirst: readonly T[],
  file: JudgedFile,
  base?: string,
): T | undefined {
  let other: T | undefined;
  for (const run of passesNewestFirst) {
    if (run.at < file.lastChangedAt) break;
    if (other && run.method !== 'test') continue;
    if (!coversFile(run, file, base)) continue;
    if (run.method === 'test') return run;
    other = run;
  }
  return other;
}

const isFailure = (run: JudgedRun) => run.outcome === 'fail' || run.outcome === 'partial';

/** A script's own name says nothing about which runner printed the result. */
const NAMELESS_RUNNERS = new Set(['npm-script', 'make']);

function sameFolder(a: string | null | undefined, b: string | null | undefined): boolean {
  return a === b || a === undefined || b === undefined;
}

function closes(pass: JudgedRun, failure: JudgedRun): boolean {
  if (pass.outcome !== 'pass' || compareRuns(pass, failure) <= 0) return false;
  const check = failure.check ?? failure.command;
  if (check !== undefined && check === (pass.check ?? pass.command))
    if (sameFolder(pass.folder, failure.folder)) return true;
  if (pass.method !== failure.method || pass.scope === 'partial') return false;
  // Unit tests that pass say nothing about browser tests that failed.
  if (
    pass.runner &&
    failure.runner &&
    pass.runner !== failure.runner &&
    !NAMELESS_RUNNERS.has(pass.runner) &&
    !NAMELESS_RUNNERS.has(failure.runner)
  )
    return false;
  if (sameFolder(pass.folder, failure.folder)) return true;
  return Boolean(pass.folder && failure.folder && isWithinFolder(pass.folder, failure.folder));
}

/**
 * The checks that still fail, newest first, one for each kind of check and folder. A failure stays
 * open until the same check passes, or a full check of the same kind passes in its folder or above.
 * A later edit, a subset or a run whose result nobody saw closes nothing.
 */
export function openFailures<T extends JudgedRun>(
  runs: readonly T[],
  /** `every`: older failures of a kind and folder too, for bookkeeping. */
  options: { every?: boolean } = {},
): T[] {
  if (!runs.some(isFailure)) return [];
  const passes = runs.filter((run) => run.outcome === 'pass');
  const open = runs
    .filter((run) => isFailure(run) && !passes.some((pass) => closes(pass, run)))
    .sort((a, b) => compareRuns(b, a));
  if (options.every) return open;
  const seen = new Set<string>();
  return open.filter((run) => {
    const key = `${run.method}\0${run.folder ?? ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
