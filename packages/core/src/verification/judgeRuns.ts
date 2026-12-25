import { isCodeCoveringMethod } from './deriveVerification.ts';
import { isWithinFolder, pathBelow, resolveFolder } from './folders.ts';
import { mayLookAt, staysInFolder } from './runArguments.ts';
import { essenceOf, familyOf, isSamePart, runsAllOf } from './sameCheck.ts';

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
  callId?: string;
  /** Where in its command it stands. */
  place?: number;
  /** Checks of the same command that may have failed instead of this one. */
  others?: ReadonlyArray<Pick<JudgedRun, 'method' | 'runner' | 'scope' | 'check' | 'folder'>>;
}

export interface JudgedFile {
  path: string;
  lastChangedAt: string;
  lastChangeSeq?: number;
  lastCallId?: string;
  lastChangePlace?: number;
}

type Order = Pick<JudgedRun, 'at' | 'seq' | 'place'>;

/** Earlier first: by the time of the event, then its number, then the place in one command. */
export function compareRuns(a: Order, b: Order): number {
  if (a.at !== b.at) return a.at < b.at ? -1 : 1;
  return (a.seq ?? 0) - (b.seq ?? 0) || (a.place ?? 0) - (b.place ?? 0);
}

export function newestRun<T extends Order>(runs: readonly T[]): T | undefined {
  let newest: T | undefined;
  for (const run of runs) if (!newest || compareRuns(run, newest) > 0) newest = run;
  return newest;
}

/** Whether a run is a full pass of a kind of check that can vouch for source code. */
export function isFullCodePass(run: Pick<JudgedRun, 'outcome' | 'scope' | 'method'>): boolean {
  return run.outcome === 'pass' && run.scope !== 'partial' && isCodeCoveringMethod(run.method);
}

/** A run that began before an edit did not see it, even when it ended after. */
export function beganAfter(run: JudgedRun, file: Omit<JudgedFile, 'path'>): boolean {
  // One command can change a file and then check it, or the other way round.
  if (run.callId !== undefined && run.callId === file.lastCallId)
    if (run.place !== undefined && file.lastChangePlace !== undefined)
      return run.place > file.lastChangePlace;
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
  if (path === null) return true;
  return (
    isWithinFolder(run.folder, path) &&
    !(staysInFolder(run.check ?? '') && pathBelow(run.folder, path).includes('/'))
  );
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

/**
 * The failure that takes the mark of a pass away from a file: the check that looked at it last does
 * not pass. Tests that passed did pass, also when types or a build fail after them. `open` holds the
 * checks that still fail, newest first.
 */
export function contradictingRun<T extends JudgedRun>(
  open: readonly T[],
  pass: JudgedRun,
  file: JudgedFile,
  base?: string,
): T | undefined {
  for (const run of open) {
    if (compareRuns(run, pass) < 0) return undefined;
    if (pass.method === 'test' ? run.method !== 'test' : !isCodeCoveringMethod(run.method))
      continue;
    if (!beganAfter(run, file)) continue;
    const path = resolveFolder(base, file.path);
    const check = run.check ?? run.command ?? '';
    const goesUp = /\s["']?\.\.(?:\/|["'\s]|$)/.test(check);
    if (run.folder && path !== null && !goesUp && !isWithinFolder(run.folder, path)) continue;
    if (run.scope === 'partial' && !mayLookAt(check, file.path)) continue;
    return run;
  }
  return undefined;
}

const isFailure = (run: JudgedRun) => run.outcome === 'fail' || run.outcome === 'partial';

function sameFolder(a: string | null | undefined, b: string | null | undefined): boolean {
  return a === b || a === undefined || b === undefined;
}

/** Whether `later` looked at everything `earlier` did: the same check, or a full one that holds it. */
function repeats(later: JudgedRun, earlier: JudgedRun): boolean {
  const check = earlier.check ?? earlier.command;
  const samePlace = sameFolder(later.folder, earlier.folder);
  if (check !== undefined && check === (later.check ?? later.command) && samePlace) return true;
  if (later.method !== earlier.method) return false;
  if (later.scope === 'partial')
    return earlier.scope === 'partial' && samePlace && isSamePart(later, earlier);
  if (!runsAllOf(later, earlier)) return false;
  if (samePlace) return true;
  return Boolean(later.folder && earlier.folder && isWithinFolder(later.folder, earlier.folder));
}

/** Whether a pass answers a failure that came before it. */
export function closes(pass: JudgedRun, failure: JudgedRun): boolean {
  return pass.outcome === 'pass' && compareRuns(pass, failure) > 0 && repeats(pass, failure);
}

/** Every check that may be the one that failed, each as a run of its own. */
function suspects(failure: JudgedRun): JudgedRun[] {
  return [failure, ...(failure.others ?? []).map((other) => ({ ...failure, ...other }))];
}

/** Whether passes answer a failure: every check of its command that may be the one that failed. */
export function isAnswered(passes: readonly JudgedRun[], failure: JudgedRun): boolean {
  return suspects(failure).every((one) => passes.some((pass) => closes(pass, one)));
}

/** Whether the check that fails had passed before: that check, and not only another of its kind. */
export function passedEarlier(runs: readonly JudgedRun[], failure: JudgedRun): boolean {
  return suspects(failure).every((one) =>
    runs.some(
      (run) => run.outcome === 'pass' && compareRuns(run, failure) < 0 && repeats(run, one),
    ),
  );
}

/**
 * Whether new runs can change which failures are open. One without a result cannot, and a pass only
 * when it answers one of them: what it answers otherwise stood behind another failure already.
 */
export function canChangeOpenFailures(
  open: readonly JudgedRun[],
  added: readonly JudgedRun[],
): boolean {
  return added.some(
    (run) =>
      isFailure(run) ||
      (run.outcome === 'pass' &&
        open.some((failure) => suspects(failure).some((one) => closes(run, one)))),
  );
}

/**
 * Runs by what can be compared with them. A long session has hundreds of failures and passes, it is
 * judged after every event, and comparing all with all would hold everything else up.
 */
class RunIndex<T extends JudgedRun> {
  readonly #byCheck = new Map<string, T[]>();
  readonly #all = new Map<string | null, T[]>();
  readonly #full = new Map<string | null, T[]>();

  add(run: T): void {
    const put = <K>(map: Map<K, T[]>, key: K) => {
      const list = map.get(key);
      if (list) list.push(run);
      else map.set(key, [run]);
    };
    const family = familyOf(run);
    put(this.#byCheck, essenceOf(run));
    put(this.#all, family);
    if (run.scope !== 'partial') put(this.#full, family);
  }

  /** Runs that may look at everything `run` did, or, with `parts`, whose all it may look at. */
  *near(run: JudgedRun, parts = false): Generator<T> {
    yield* this.#byCheck.get(essenceOf(run)) ?? [];
    if (parts && run.scope === 'partial') return;
    const lists = parts ? this.#all : this.#full;
    const family = familyOf(run);
    if (family === null) for (const list of lists.values()) yield* list;
    else for (const key of [family, null]) yield* lists.get(key) ?? [];
  }
}

function some<T>(items: Iterable<T>, test: (item: T) => boolean): boolean {
  for (const item of items) if (test(item)) return true;
  return false;
}

/**
 * The checks that still fail, newest first, each once. A failure stays open until the same check
 * passes, or a full check that is known to hold it passes in its folder or above. A later edit, a
 * smaller part, another script or a run whose result nobody saw closes nothing.
 */
export function openFailures<T extends JudgedRun>(runs: readonly T[]): T[] {
  if (!runs.some(isFailure)) return [];
  // Of the passes of one check only the newest matters.
  const newest = new Map<string, T>();
  for (const run of runs) {
    if (run.outcome !== 'pass') continue;
    const key = `${run.check ?? run.command}\0${run.folder}\0${run.method}\0${run.scope}\0${run.runner}`;
    const known = newest.get(key);
    if (!known || compareRuns(run, known) > 0) newest.set(key, run);
  }
  const passes = new RunIndex<T>();
  for (const pass of newest.values()) passes.add(pass);
  const answered = (run: T) =>
    suspects(run).every((one) => some(passes.near(one), (pass) => closes(pass, one)));

  const open: T[] = [];
  const known = new RunIndex<T>();
  for (const run of runs.filter(isFailure).sort((a, b) => compareRuns(b, a))) {
    // The same failure again. One that may be another step's is that only for the same command.
    const same = (newer: T) =>
      !run.others || (newer.command !== undefined && newer.command === run.command);
    const again =
      some(known.near(run), (newer) => same(newer) && repeats(newer, run)) ||
      (!run.others && some(known.near(run, true), (newer) => repeats(run, newer)));
    if (again || answered(run)) continue;
    open.push(run);
    known.add(run);
  }
  return open;
}
