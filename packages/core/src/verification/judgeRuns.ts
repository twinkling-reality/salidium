import type { Verification } from '../state/runState.ts';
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
  /** A file was changed for this run alone and put back. */
  trial?: object;
  /** Changes were put aside for a while, and it ran without them. */
  aside?: object;
  caveats?: readonly string[];
}

/**
 * Whether a run says nothing about the files as they are: one of them was changed for it and put
 * back, or changes were away while it ran and came back. It is not the last one, its failure is not
 * open, and its pass answers nothing.
 */
export const standsApart = ({ trial, aside }: Pick<JudgedRun, 'trial' | 'aside'>): boolean =>
  trial !== undefined || aside !== undefined;

export const ofTheFiles = <T extends Pick<JudgedRun, 'trial' | 'aside'>>(runs: readonly T[]): T[] =>
  runs.filter((run) => !standsApart(run));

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
 * checks that still fail, newest first. One that nobody heard speaks only against an earlier pass of
 * its own.
 */
export function contradictingRun<T extends JudgedRun>(
  open: readonly T[],
  pass: JudgedRun,
  file: JudgedFile,
  base?: string,
): T | undefined {
  for (const run of open) {
    if (compareRuns(run, pass) < 0) return undefined;
    if (wasUnheard(run) && !repeats(run, pass) && !repeats(pass, run)) continue;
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

/** Whether its command failed or a failure was printed, and nobody knows whether that was this run. */
export const mayHaveFailed = ({
  outcome,
  caveats = [],
  counts,
}: Pick<Verification, 'outcome' | 'counts'> & { caveats?: readonly string[] }): boolean =>
  outcome === 'unknown' &&
  (caveats.includes('failure-not-attributed') ||
    caveats.includes('failure-shared') ||
    Boolean(counts?.failed));

/** Whether it ran, and neither its end nor a word of it came through: `npx tsc --noEmit | wc -l`. */
export const wasUnheard = ({ outcome, caveats }: JudgedRun): boolean =>
  outcome === 'unknown' && caveats?.includes('output-hidden') === true;

function sameFolder(a: string | null | undefined, b: string | null | undefined): boolean {
  return a === b || a === undefined || b === undefined;
}

/** Whether `later` looked at everything `earlier` did: the same check, or a full one that holds it. */
export function repeats(later: JudgedRun, earlier: JudgedRun): boolean {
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
  return (
    pass.outcome === 'pass' &&
    !standsApart(pass) &&
    compareRuns(pass, failure) > 0 &&
    repeats(pass, failure)
  );
}

/** Every check that may be the one that failed, each as a run of its own. */
export function suspects<T extends JudgedRun>(failure: T): T[] {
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

/**
 * The passes or the failures of one check in one place, the oldest first. The newest speaks for all:
 * what an older pass answers it answers too, and what answers or repeats it does so for the older.
 */
interface Check<T> {
  runs: T[];
  /** The newest failure, while it is open. */
  open: T | undefined;
  /** Or the open check of which a newer failure is this one again. */
  again: Check<T> | undefined;
}

/** The words that name a check. One that may be another step's is named by its whole command. */
const wordsOf = ({ others, check, command }: JudgedRun) => (others ? command : (check ?? command));

/** Whether runs with the same words and folder are of one check: `repeats` looks at no more. */
function isSameCheck(a: JudgedRun, b: JudgedRun): boolean {
  if (a.method !== b.method || a.scope !== b.scope || a.runner !== b.runner) return false;
  // What answers a failure of its tests may not answer an error behind tests that passed.
  if (a.outcome !== b.outcome) return false;
  // Only in a check does ` + ` join several, so one told by its command is never the same.
  if (a.check !== b.check) return false;
  return a.others === b.others || JSON.stringify(a.others) === JSON.stringify(b.others);
}

type Compare<T> = (a: T, b: T) => number;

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
export function insert<T>(list: T[], item: T, compare: Compare<T>): void {
  const at = countBefore(list, (one) => compare(one, item) < 0);
  if (list[at] !== item) list.splice(at, 0, item);
}

function takeOut<T>(list: T[], item: T): void {
  const at = list.lastIndexOf(item);
  if (at >= 0) list.splice(at, 1);
}

type Name = string | null | undefined;
type Lists<T> = Map<Name, Array<Check<T>>>;

/**
 * Checks by what can be compared with them, each list in the order of the newest runs. A long
 * session has hundreds of them, it is judged after every event, and comparing all with all would
 * hold everything else up.
 */
class Checks<T extends JudgedRun> {
  readonly #byAge: Compare<T>;
  /** By folder and words. A key joined of both would be made for each run and kept for each check. */
  readonly #byWords = new Map<Name, Lists<T>>();
  /** Parts by what they run. */
  readonly #parts: Lists<T> = new Map();
  /** Full checks by their family, and with the parts among them. */
  readonly #full: Lists<T> = new Map();
  readonly #all: Lists<T> = new Map();
  /** Failures that may be another step's, by their command. */
  readonly #byCommand: Lists<T> = new Map();

  constructor(byAge: Compare<T>) {
    this.#byAge = byAge;
  }

  readonly byNewest: Compare<Check<T>> = (a, b) => {
    const [one, other] = [a.runs.at(-1), b.runs.at(-1)];
    return one && other ? this.#byAge(one, other) : 0;
  };

  /** Puts a run to its check. Gives the check when that is its newest run now. */
  add(run: T): Check<T> | undefined {
    const known = this.#checkOf(run);
    // Every list begins with its first entry. One that begins empty gets room for many, and most
    // stay this short.
    const check = known ?? { runs: [run], open: undefined, again: undefined };
    if (known) insert(known.runs, run, this.#byAge);
    else this.#enter(check, run);
    if (check.runs.at(-1) !== run) return undefined;
    for (const [lists, name] of this.#placesOf(run)) {
      const list = lists.get(name);
      if (known && list) takeOut(list, check);
      if (list) insert(list, check, this.byNewest);
      else lists.set(name, [check]);
    }
    return check;
  }

  /** Takes a run out of its check. Gives the check when that was its newest run. */
  remove(run: T): Check<T> | undefined {
    const check = this.#checkOf(run);
    if (!check) return undefined;
    const wasNewest = check.runs.at(-1) === run;
    takeOut(check.runs, run);
    if (!wasNewest) return undefined;
    for (const [lists, name] of this.#placesOf(run)) {
      const list = lists.get(name) ?? [];
      takeOut(list, check);
      if (check.runs.length > 0) insert(list, check, this.byNewest);
      else if (list.length === 0) lists.delete(name);
    }
    if (check.runs.length === 0) this.#forget(check, run);
    return check;
  }

  #checkOf(run: T): Check<T> | undefined {
    const alike = this.withWords(run.folder, wordsOf(run));
    return alike.find(({ runs }) => isSameCheck(runs[0] as T, run));
  }

  #enter(check: Check<T>, run: T): void {
    const inFolder = this.#byWords.get(run.folder) ?? new Map<Name, Array<Check<T>>>();
    this.#byWords.set(run.folder, inFolder);
    const alike = inFolder.get(wordsOf(run));
    if (alike) alike.push(check);
    else inFolder.set(wordsOf(run), [check]);
  }

  #forget(check: Check<T>, run: T): void {
    const inFolder = this.#byWords.get(run.folder);
    const alike = inFolder?.get(wordsOf(run)) ?? [];
    takeOut(alike, check);
    if (alike.length === 0) inFolder?.delete(wordsOf(run));
  }

  /** Where a check stands. A failure stands also where the checks do that may have failed instead. */
  #placesOf(run: T): Array<[Lists<T>, Name]> {
    const places: Array<[Lists<T>, Name]> = run.others ? [[this.#byCommand, run.command]] : [];
    for (const one of suspects(run)) {
      const family = familyOf(one);
      places.push([this.#all, family]);
      places.push(one.scope === 'partial' ? [this.#parts, essenceOf(one)] : [this.#full, family]);
    }
    return places;
  }

  /** The checks that are told with these words in this folder, mostly one. */
  withWords(folder: Name, words: Name): ReadonlyArray<Check<T>> {
    return this.#byWords.get(folder)?.get(words) ?? [];
  }

  ofCommand(command: string | undefined): ReadonlyArray<Check<T>> {
    return this.#byCommand.get(command) ?? [];
  }

  /**
   * The checks that may hold `run` and those that it may hold. With `from` and `to` only those of
   * which the newest run lies between these moments.
   */
  near(run: JudgedRun, from?: Order, to?: Order): Array<Check<T>> {
    // Of a whole list the passes are taken in while there are no failures yet.
    if (this.#all.size === 0) return [];
    const isPart = run.scope === 'partial';
    const byFamily = isPart ? this.#full : this.#all;
    const family = familyOf(run);
    const lists =
      family === null ? [...byFamily.values()] : [byFamily.get(family), byFamily.get(null)];
    if (isPart) lists.push(this.#parts.get(essenceOf(run)));
    const compare = ({ runs }: Check<T>, moment: Order) => compareRuns(runs.at(-1) as T, moment);
    let found: Array<Check<T>> = [];
    for (const list of lists) {
      if (!list) continue;
      const first = from ? countBefore(list, (check) => compare(check, from) < 0) : 0;
      const end = to ? countBefore(list, (check) => compare(check, to) <= 0) : list.length;
      found = found.concat(list.slice(first, end));
    }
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
  /** In the order in which they were taken in. */
  readonly #runs: T[] = [];
  /** The oldest first. Of two at the same moment the one that was taken in first counts as newer. */
  readonly #byAge: Compare<T> = (a, b) =>
    compareRuns(a, b) || (a === b ? 0 : this.#runs.indexOf(b) - this.#runs.indexOf(a));
  readonly #newestFirst: Compare<T> = (a, b) => this.#byAge(b, a);
  readonly #passed = new Checks<T>(this.#byAge);
  readonly #failed = new Checks<T>(this.#byAge);
  /** Failures that may be another step's stand apart: only their own command repeats them. */
  readonly #unclear = new Checks<T>(this.#byAge);
  readonly #open: T[] = [];
  #list: T[] | undefined;

  /** The newest first, each check once. The same list as long as nothing changes. */
  get open(): T[] {
    this.#list ??= this.#open.slice();
    return this.#list;
  }

  /** Takes runs in. Gives the failures from before that the passes among them answer. */
  add(added: readonly T[]): T[] {
    const runs = ofTheFiles(added);
    for (const run of runs) this.#runs.push(run);
    // Of many at once only the newest of a check has to be looked at, and after all passes.
    const newestFirst = runs.sort((a, b) => compareRuns(b, a));
    const passes = newestFirst.filter(({ outcome }) => outcome === 'pass');
    const answered = passes.flatMap((pass) => this.#addPass(pass));
    for (const run of newestFirst) {
      const failed = isFailure(run) && this.#failuresLike(run).add(run);
      if (failed) this.#lookAt([failed]);
    }
    return answered;
  }

  #addPass(pass: T): T[] {
    const passed = this.#passed.add(pass);
    if (!passed) return [];
    // What failed before the last pass of the same check was held against that one.
    const last = passed.runs.at(-2);
    const answered: T[] = [];
    const changed: Array<Check<T>> = [];
    for (const failed of this.#failuresNear(pass, last)) {
      const { runs, open, again } = failed;
      // What answered its newest failure answered them all.
      if (!open && !again) continue;
      if (!suspects(runs[0] as T).some((one) => repeats(pass, one))) continue;
      const from = last ? countBefore(runs, (run) => compareRuns(run, last) < 0) : 0;
      const to = countBefore(runs, (run) => compareRuns(run, pass) < 0);
      for (const run of runs.slice(from, to))
        if (!run.others || this.isAnswered(run)) answered.push(run);
      if (to === runs.length) changed.push(failed);
    }
    this.#lookAt(changed);
    return answered;
  }

  /** Takes a run out again, because a better record of it came. */
  remove(run: T): void {
    if (isFailure(run)) {
      const failed = this.#failuresLike(run).remove(run);
      if (failed) this.#lookAt([failed]);
    } else if (run.outcome === 'pass') {
      const passed = this.#passed.remove(run);
      const later = passed ? this.#failuresNear(run, passed.runs.at(-1)) : [];
      this.#lookAt(later.filter(({ open, again }) => !open && !again));
    }
    takeOut(this.#runs, run);
  }

  #failuresLike(run: T): Checks<T> {
    return run.others ? this.#unclear : this.#failed;
  }

  #failuresNear(run: T, from?: Order): Array<Check<T>> {
    return this.#failed.near(run, from).concat(this.#unclear.near(run, from));
  }

  /** Whether passes answer a failure: every check of its command that may be the one that failed. */
  isAnswered(failure: JudgedRun): boolean {
    return suspects(failure).every((one) => {
      const isPassed = ({ runs }: Check<T>) => closes(runs.at(-1) as T, one);
      // Mostly the check itself passed, and then no other one has to be looked at.
      const itself = this.#passed.withWords(one.folder, one.check ?? one.command);
      return itself.some(isPassed) || this.#passed.near(one, failure).some(isPassed);
    });
  }

  /** Looks at checks of which a failure or its answer came or went, and at all that hangs on them. */
  #lookAt(changed: Array<Check<T>>): void {
    const { byNewest } = this.#failed;
    // The newest first, because whether a failure is open depends on the newer ones.
    changed.sort(byNewest);
    for (let check = changed.pop(); check; check = changed.pop()) {
      const before = check.open;
      this.#judge(check);
      const now = check.open;
      const run = now ?? before;
      if (now === before || !run) continue;
      if (before) takeOut(this.#open, before);
      if (now) insert(this.#open, now, this.#newestFirst);
      this.#list = undefined;
      // When it only failed again, what it hid stays hidden, and what it did not hide open.
      const failedAgain = before && now && this.#byAge(before, now) < 0;
      const older = failedAgain
        ? this.#failed.near(run, before, now)
        : this.#failed.near(run, undefined, before ?? now);
      // The command of a check can be another one each time.
      for (const one of [before, now]) if (one) older.push(...this.#unclear.ofCommand(one.command));
      for (const one of older) {
        const isHidden = one.again === check;
        if ((isHidden || one.open) && this.#hides(check, one) !== isHidden)
          insert(changed, one, byNewest);
      }
    }
  }

  /** Works out whether the newest failure of a check is open, and why not. */
  #judge(check: Check<T>): void {
    const newest = check.runs.at(-1);
    check.open = undefined;
    check.again = undefined;
    if (!newest || this.isAnswered(newest)) return;
    check.again = this.#failuresNear(newest, newest).find((newer) => this.#hides(newer, check));
    if (!check.again) check.open = newest;
  }

  /** Whether a check is open with a newer failure that is the one of `older` again. */
  #hides({ open }: Check<T>, older: Check<T>): boolean {
    const failure = older.runs.at(-1);
    return Boolean(open && failure && this.#byAge(open, failure) > 0 && isAgain(failure, open));
  }
}

/** The checks of a list that still fail, the newest first, each once. */
export function openFailures<T extends JudgedRun>(runs: readonly T[]): T[] {
  if (!runs.some(isFailure)) return [];
  const failures = new Failures<T>();
  failures.add(runs);
  return failures.open;
}
