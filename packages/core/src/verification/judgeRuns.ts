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
  // The folder first: it tells the packages of a project apart, and costs less than the words.
  const isAbove = later.folder && earlier.folder && isWithinFolder(later.folder, earlier.folder);
  return Boolean(samePlace || isAbove) && runsAllOf(later, earlier);
}

/** Whether a pass answers a failure that came before it. */
export function closes(pass: JudgedRun, failure: JudgedRun): boolean {
  return pass.outcome === 'pass' && compareRuns(pass, failure) > 0 && repeats(pass, failure);
}

/** Every check that may be the one that failed, each as a run of its own. */
function suspects(failure: JudgedRun): JudgedRun[] {
  return [failure, ...(failure.others ?? []).map((other) => ({ ...failure, ...other }))];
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
 * Whether a newer failure is this one again. One that may be another step's is that only for the
 * same command.
 */
function isAgain(run: JudgedRun, newer: JudgedRun): boolean {
  if (!run.others) return repeats(newer, run) || repeats(run, newer);
  return newer.command !== undefined && newer.command === run.command && repeats(newer, run);
}

/** The number says which came first: of two at the same moment that one counts as the newer. */
interface Taken<T> {
  run: T;
  nr: number;
}

const byAge = <T extends JudgedRun>(a: Taken<T>, b: Taken<T>) =>
  compareRuns(a.run, b.run) || b.nr - a.nr;

/**
 * The passes or the failures of one check in one place. Only the newest speaks for it: what answers
 * it answers the older ones too, and what repeats it repeats them.
 */
interface Check<T> {
  /** The oldest first. */
  runs: Array<Taken<T>>;
  /** The newest pass, or the newest failure while it is open. */
  shown: Taken<T> | undefined;
  /** Why a failure is not open: the passes that answer it, or the newer failure that is the same. */
  because: ReadonlyArray<Check<T>>;
}

const byNewest = <T extends JudgedRun>(a: Check<T>, b: Check<T>) => {
  const [one, other] = [a.runs.at(-1), b.runs.at(-1)];
  return one && other ? byAge(one, other) : 0;
};

/** Runs that agree in it are the same check in one place: `repeats` and `isAgain` look at no more. */
function keyOf(run: JudgedRun): string {
  const { command, check = command, folder, method, scope, runner, others } = run;
  const parts = [run.outcome === 'pass', check, folder, method, scope, runner];
  if (others) parts.push(command, JSON.stringify(others));
  // Joined at once: a key put together step by step keeps each step in memory.
  return parts.map(String).join('\0');
}

/** Whether what a check shows is a reason for a failure not to be open. */
function settles<T extends JudgedRun>({ shown }: Check<T>, { runs }: Check<T>): boolean {
  const failure = runs.at(-1);
  if (!shown || !failure) return false;
  if (isFailure(shown.run)) return byAge(shown, failure) > 0 && isAgain(failure.run, shown.run);
  return suspects(failure.run).some((one) => closes(shown.run, one));
}

/**
 * Checks by what can be compared with them. A long session has hundreds of them, it is judged after
 * every event, and comparing all with all would hold everything else up.
 */
class CheckIndex<C> {
  readonly #parts = new Map<string, C[]>();
  readonly #full = new Map<string | null, C[]>();
  readonly #all = new Map<string | null, C[]>();

  add(run: JudgedRun, check: C): void {
    const put = <K>(map: Map<K, C[]>, key: K) => {
      const list = map.get(key);
      if (list) list.push(check);
      else map.set(key, [check]);
    };
    const family = familyOf(run);
    put(this.#all, family);
    if (run.scope === 'partial') put(this.#parts, essenceOf(run));
    else put(this.#full, family);
  }

  /** The checks that may hold `run`, and those that it may hold. */
  near(run: JudgedRun): C[] {
    const isPart = run.scope === 'partial';
    const found = isPart ? [...(this.#parts.get(essenceOf(run)) ?? [])] : [];
    const lists = isPart ? this.#full : this.#all;
    const family = familyOf(run);
    for (const key of family === null ? lists.keys() : [family, null])
      for (const check of lists.get(key) ?? []) found.push(check);
    return found;
  }
}

/** Puts something into a list that is in order, before what is equal to it. */
export function insert<T>(list: T[], item: T, compare: (a: T, b: T) => number): void {
  let [from, to] = [0, list.length];
  while (from < to) {
    const middle = (from + to) >> 1;
    if (compare(list[middle] as T, item) < 0) from = middle + 1;
    else to = middle;
  }
  list.splice(from, 0, item);
}

/**
 * The checks that still fail. A failure stays open until the same check passes, or a full check that
 * is known to hold it passes in its folder or above. A later edit, a smaller part, another script or
 * a run whose result nobody saw closes nothing.
 *
 * Runs come and go one by one, in any order, and only what a run can change is looked at again.
 */
export class Failures<T extends JudgedRun> {
  #count = 0;
  readonly #checks = new Map<string, Check<T>>();
  readonly #passed = new CheckIndex<Check<T>>();
  /** Also by the checks that may have failed instead. */
  readonly #failed = new CheckIndex<Check<T>>();
  /** The oldest first. */
  readonly #open: Array<Taken<T>> = [];
  #list: T[] | undefined;

  /** The newest first, each check once. The same list as long as nothing changes. */
  get open(): T[] {
    this.#list ??= this.#open.map(({ run }) => run).reverse();
    return this.#list;
  }

  /** Of many at once each failure is looked at once: behind the passes, and the newest first. */
  add(runs: readonly T[]): void {
    for (const run of runs) if (run.outcome === 'pass') this.#take(run);
    for (const run of runs.filter(isFailure).sort((a, b) => compareRuns(b, a))) this.#take(run);
  }

  #take(run: T): void {
    const key = keyOf(run);
    const taken = { run, nr: this.#count++ };
    let check = this.#checks.get(key);
    if (check) insert(check.runs, taken, byAge);
    else {
      check = { runs: [taken], shown: undefined, because: [] };
      this.#checks.set(key, check);
      const index = run.outcome === 'pass' ? this.#passed : this.#failed;
      for (const one of suspects(run)) index.add(one, check);
    }
    if (check.runs.at(-1) === taken) this.#lookAgain(check);
  }

  /** Takes a run out again, because a better record of it came. */
  remove(run: T): void {
    const check = this.#checks.get(keyOf(run));
    const at = check?.runs.findLastIndex((one) => one.run === run) ?? -1;
    if (!check || at < 0) return;
    check.runs.splice(at, 1);
    this.#lookAgain(check);
  }

  /** Whether passes answer a failure: every check of its command that may be the one that failed. */
  isAnswered(failure: JudgedRun): boolean {
    return this.#answersTo(failure).length > 0;
  }

  /** Looks at a check of which a run came or went, and at every failure for which that matters. */
  #lookAgain(changed: Check<T>): void {
    const waiting = [changed];
    // The newest first, because whether a failure is open depends on the newer ones.
    for (let check = waiting.pop(); check; check = waiting.pop()) {
      const before = check.shown;
      check.shown = undefined;
      check.because = this.#reasonsFor(check);
      if (check.because.length === 0) check.shown = check.runs.at(-1);
      const run = (check.shown ?? before)?.run;
      if (check.shown === before || !run) continue;
      if (isFailure(run)) {
        if (before) this.#open.splice(this.#open.lastIndexOf(before), 1);
        if (check.shown) insert(this.#open, check.shown, byAge);
        this.#list = undefined;
      }
      // The open ones that this answers or repeats, and the others that were not open because of it.
      for (const one of this.#failed.near(run))
        if (one.shown ? settles(check, one) : one.because.includes(check) && !settles(check, one))
          insert(waiting, one, byNewest);
    }
  }

  #reasonsFor(check: Check<T>): Array<Check<T>> {
    const run = check.runs.at(-1)?.run;
    if (!run || run.outcome === 'pass') return [];
    const passes = this.#answersTo(run);
    if (passes.length > 0) return passes;
    const newer = this.#failed.near(run).find((one) => settles(one, check));
    return newer ? [newer] : [];
  }

  /** A pass for each check that may be the one that failed, or nothing when one of them has none. */
  #answersTo(failure: JudgedRun): Array<Check<T>> {
    const passes = suspects(failure).map((one) =>
      this.#passed.near(one).find(({ shown }) => shown && closes(shown.run, one)),
    );
    return passes.every((pass) => pass !== undefined) ? passes : [];
  }
}

/** The checks of a list that still fail, the newest first, each once. */
export function openFailures<T extends JudgedRun>(runs: readonly T[]): T[] {
  if (!runs.some(isFailure)) return [];
  const failures = new Failures<T>();
  failures.add(runs);
  return failures.open;
}
