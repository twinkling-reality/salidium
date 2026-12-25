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

export const isFailure = (run: JudgedRun) => run.outcome === 'fail' || run.outcome === 'partial';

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
  if (!failure.others) return [failure];
  return [failure, ...failure.others.map((other) => ({ ...failure, ...other }))];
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

/** A run, and when it was taken in: of two at the same moment the first one counts as the newer. */
interface Taken<T> {
  run: T;
  nr: number;
}

const byAge = <T extends JudgedRun>(a: Taken<T>, b: Taken<T>) =>
  compareRuns(a.run, b.run) || b.nr - a.nr;
const newestFirst = <T extends JudgedRun>(a: Taken<T>, b: Taken<T>) => byAge(b, a);

/**
 * The passes or the failures of one check in one place, the oldest first. The newest speaks for all:
 * what an older pass answers it answers too, and what answers or repeats it does so for the older.
 */
interface Check<T> {
  runs: Array<Taken<T>>;
  /** The newest failure, while it is open. */
  open?: Taken<T>;
  /** Or the open check of which a newer failure is this one again. */
  again?: Check<T>;
  /** The failures of which nobody was told yet that a pass answered them. */
  waiting: Array<Taken<T>>;
}

const byNewest = <T extends JudgedRun>(a: Check<T>, b: Check<T>) => {
  const one = a.runs.at(-1);
  const other = b.runs.at(-1);
  return one && other ? byAge(one, other) : 0;
};

/** Whether a check is open with a newer failure that is the one of `older` again. */
function hides<T extends JudgedRun>({ open }: Check<T>, older: Check<T>): boolean {
  const failure = older.runs.at(-1);
  return Boolean(open && failure && byAge(open, failure) > 0 && isAgain(failure.run, open.run));
}

/** Runs that agree in it are the same check in one place: `repeats` looks at no more. */
function keyOf({ command, check, folder, method, scope, runner, others }: JudgedRun) {
  // Only in a check does ` + ` join several, so one told by its command is never the same.
  const name = check ?? `\0${command}`;
  // Joined at once: a key put together step by step keeps each step in memory.
  const key = [name, String(folder), method, scope, runner].join('\0');
  return others ? [key, command, JSON.stringify(others)].join('\0') : key;
}

/** How many at the start of a list, which is in order, come before something. */
function countBefore<T>(list: readonly T[], isBefore: (item: T) => boolean): number {
  let from = 0;
  let to = list.length;
  // Mostly none of them does or all do.
  if (to === 0 || !isBefore(list[0] as T)) return 0;
  if (isBefore(list[to - 1] as T)) return to;
  while (from < to) {
    const middle = (from + to) >> 1;
    if (isBefore(list[middle] as T)) from = middle + 1;
    else to = middle;
  }
  return from;
}

/** Puts something into a list that is in order, once, before what is equal to it. */
export function insert<T>(list: T[], item: T, compare: (a: T, b: T) => number): void {
  const at = countBefore(list, (one) => compare(one, item) < 0);
  if (list[at] !== item) list.splice(at, 0, item);
}

function takeOut<T>(list: T[], item: T): void {
  const at = list.lastIndexOf(item);
  if (at >= 0) list.splice(at, 1);
}

/**
 * Checks by what can be compared with them, each list in the order of the newest runs. A long
 * session has hundreds of them, it is judged after every event, and comparing all with all would
 * hold everything else up.
 */
class Checks<T extends JudgedRun> {
  readonly #byKey = new Map<string, Check<T>>();
  /** Parts by what they run. */
  readonly #parts = new Map<string, Array<Check<T>>>();
  /** Full checks by their family, and with the parts among them. */
  readonly #full = new Map<string | null, Array<Check<T>>>();
  readonly #all = new Map<string | null, Array<Check<T>>>();
  /** Failures that may be those of one step or another, by their command. */
  readonly #unclear = new Map<string | undefined, Array<Check<T>>>();

  /** Puts a run to its check. Gives the check when that is its newest run now. */
  add(taken: Taken<T>): Check<T> | undefined {
    const key = keyOf(taken.run);
    const known = this.#byKey.get(key);
    const check = known ?? { runs: [taken], waiting: [] };
    if (known) insert(known.runs, taken, byAge);
    else this.#byKey.set(key, check);
    if (isFailure(taken.run)) insert(check.waiting, taken, byAge);
    if (check.runs.at(-1) !== taken) return undefined;
    for (const list of this.#listsOf(taken.run)) {
      if (known) takeOut(list, check);
      insert(list, check, byNewest);
    }
    return check;
  }

  /** Takes a run out of its check. Gives the check when that was its newest run. */
  remove(run: T): Check<T> | undefined {
    const key = keyOf(run);
    const check = this.#byKey.get(key);
    const taken = check?.runs.findLast((one) => one.run === run);
    if (!check || !taken) return undefined;
    const isNewest = check.runs.at(-1) === taken;
    takeOut(check.runs, taken);
    takeOut(check.waiting, taken);
    if (!isNewest) return undefined;
    for (const list of this.#listsOf(run)) {
      takeOut(list, check);
      if (check.runs.length > 0) insert(list, check, byNewest);
    }
    if (check.runs.length === 0) this.#byKey.delete(key);
    return check;
  }

  /** A failure stands also in the lists of the checks that may have failed instead. */
  #listsOf(run: T): Array<Array<Check<T>>> {
    const listAt = <K>(lists: Map<K, Array<Check<T>>>, key: K) => {
      let list = lists.get(key);
      if (!list) {
        list = [];
        lists.set(key, list);
      }
      return list;
    };
    const lists = run.others ? [listAt(this.#unclear, run.command)] : [];
    for (const one of suspects(run)) {
      const family = familyOf(one);
      lists.push(listAt(this.#all, family));
      if (one.scope === 'partial') lists.push(listAt(this.#parts, essenceOf(one)));
      else lists.push(listAt(this.#full, family));
    }
    return lists;
  }

  unclear(command: string | undefined): ReadonlyArray<Check<T>> {
    return this.#unclear.get(command) ?? [];
  }

  /**
   * The checks that may hold `run` and those that it may hold. With `since` only those that ran at
   * that moment or later.
   */
  near(run: JudgedRun, since?: Order): Array<Check<T>> {
    const isPart = run.scope === 'partial';
    const byFamily = isPart ? this.#full : this.#all;
    const family = familyOf(run);
    const lists =
      family === null ? [...byFamily.values()] : [byFamily.get(family), byFamily.get(null)];
    if (isPart) lists.push(this.#parts.get(essenceOf(run)));
    const isBefore = ({ runs }: Check<T>) => {
      const newest = runs.at(-1)?.run;
      return since !== undefined && newest !== undefined && compareRuns(newest, since) < 0;
    };
    let found: Array<Check<T>> = [];
    for (const list of lists)
      if (list) found = found.concat(list.slice(countBefore(list, isBefore)));
    return found;
  }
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
  readonly #passed = new Checks<T>();
  readonly #failed = new Checks<T>();
  readonly #open: Array<Taken<T>> = [];
  #list: T[] | undefined;

  /** The newest first, each check once. The same list as long as nothing changes. */
  get open(): T[] {
    this.#list ??= this.#open.map(({ run }) => run);
    return this.#list;
  }

  /** Takes runs in. Gives the failures that the passes among them are the first to answer. */
  add(runs: readonly T[]): T[] {
    const taken = runs.map((run) => ({ run, nr: this.#count++ }));
    // Of many at once only the newest of a check has to be looked at, and after all passes.
    taken.sort(newestFirst);
    const passes = taken.filter(({ run }) => run.outcome === 'pass');
    const answered = passes.flatMap((pass) => this.#addPass(pass));
    for (const one of taken) {
      const failed = isFailure(one.run) && this.#failed.add(one);
      if (failed) this.#lookAt([failed]);
    }
    return answered;
  }

  #addPass(pass: Taken<T>): T[] {
    const passed = this.#passed.add(pass);
    if (!passed) return [];
    const { run } = pass;
    const answered: T[] = [];
    const changed: Array<Check<T>> = [];
    // What failed before the last pass of the same check was held against that one.
    for (const failed of this.#failed.near(run, passed.runs.at(-2)?.run)) {
      const { runs, open, again, waiting } = failed;
      if (!runs[0] || !(open || again || waiting.length > 0)) continue;
      if (!suspects(runs[0].run).some((one) => closes(run, one))) continue;
      // The oldest first: what answers one of them answers those before it.
      while (waiting[0] && this.isAnswered(waiting[0].run)) {
        answered.push(waiting[0].run);
        waiting.shift();
      }
      changed.push(failed);
    }
    this.#lookAt(changed);
    return answered;
  }

  /** Takes a run out again, because a better record of it came. */
  remove(run: T): void {
    if (isFailure(run)) {
      const failed = this.#failed.remove(run);
      if (failed) this.#lookAt([failed]);
    } else if (run.outcome === 'pass') {
      const passed = this.#passed.remove(run);
      if (!passed) return;
      const later = this.#failed.near(run, passed.runs.at(-1)?.run);
      this.#lookAt(later.filter(({ open, again }) => !open && !again));
    }
  }

  /** Whether passes answer a failure: every check of its command that may be the one that failed. */
  isAnswered(failure: JudgedRun): boolean {
    return suspects(failure).every((one) =>
      this.#passed.near(one, failure).some(({ runs }) => {
        const pass = runs.at(-1)?.run;
        return pass !== undefined && closes(pass, one);
      }),
    );
  }

  /** Looks at checks of which a failure or its answer came or went, and at all that hangs on them. */
  #lookAt(changed: Array<Check<T>>): void {
    // The newest first, because whether a failure is open depends on the newer ones.
    changed.sort(byNewest);
    for (let check = changed.pop(); check; check = changed.pop()) {
      const before = check.open;
      this.#judge(check);
      const now = check.open;
      const run = (now ?? before)?.run;
      if (now === before || !run) continue;
      if (before) takeOut(this.#open, before);
      if (now) insert(this.#open, now, newestFirst);
      this.#list = undefined;
      const lookAlso = (older: Check<T>) => {
        const isHidden = older.again === check;
        if ((isHidden || older.open) && hides(check, older) !== isHidden)
          insert(changed, older, byNewest);
      };
      // When it only failed again, what it hid stays hidden, and what it did not hide open.
      const former = before && now && byAge(before, now) < 0 ? before.run : undefined;
      for (const older of this.#failed.near(run, former))
        if (!older.runs[0]?.run.others) lookAlso(older);
      // One that may be another step's is this one only in the same command.
      for (const older of this.#failed.unclear(before?.run.command)) lookAlso(older);
      for (const older of this.#failed.unclear(now?.run.command)) lookAlso(older);
    }
  }

  /** Works out whether the newest failure of a check is open, and why not. */
  #judge(check: Check<T>): void {
    const newest = check.runs.at(-1);
    check.open = undefined;
    check.again = undefined;
    if (!newest || this.isAnswered(newest.run)) return;
    check.again = this.#failed.near(newest.run, newest.run).find((newer) => hides(newer, check));
    if (!check.again) check.open = newest;
  }
}

/** The checks of a list that still fail, the newest first, each once. */
export function openFailures<T extends JudgedRun>(runs: readonly T[]): T[] {
  if (!runs.some(isFailure)) return [];
  const failures = new Failures<T>();
  failures.add(runs);
  return failures.open;
}
