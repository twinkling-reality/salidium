import type { Counts } from '../../packages/protocol/src/index.ts';
import {
  type Commit,
  changes,
  type Files,
  Folder,
  type Moment,
  type Played,
  played,
} from './folderModel.ts';
import { type Recorded, SAID, stepOf } from './record.ts';
import {
  ANSWERS,
  type Answer,
  CHECKS,
  type Check,
  type CheckName,
  CWD,
  type End,
  FILES,
  looksAt,
  NO_TESTS,
  type Part,
  type Place,
  type Session,
  type Step,
  testsOf,
  type Unfinished,
} from './session.ts';

/*
 * What is true of a made-up session, worked out from the bytes of the model and from nothing of the
 * product. A run is worth something for the person who reads the page when the files that it looked
 * at had the bytes that they have at the end.
 */

/**
 * How a file came to have other bytes than a run saw. `later`: they are new, or the file was
 * `deleted`. In all other cases they are older than the run, and it looked at something that was
 * there only for a while or in another place. The kinds are those that the plan of the new judge
 * tells apart. `tried`: the command of the run took its own change back, and its record proves it.
 * `undone`, or `restored` by Git: a change was taken back in another way. `aside`: put aside for good,
 * else as a whole `stash` or one file `alone`. `broken`: this session changed a file in that place.
 */
export type Way =
  | ('later' | 'deleted' | 'aside')
  | ('tried' | 'undone' | 'restored' | 'stash' | 'alone' | 'commit' | 'broken' | Place);
const FOR_GOOD: readonly Way[] = ['later', 'deleted', 'aside'];
const WAYS: { readonly [step in Step['do']]?: Way } = {
  undo: 'undone',
  bring: 'undone',
  restore: 'restored',
  stash: 'aside',
  unstash: 'stash',
  switch: 'commit',
};

/** Git only moves files. These write them. */
const WRITES: ReadonlySet<Step['do']> = new Set<Step['do']>([
  ...(['edit', 'make', 'sed', 'script', 'remove', 'undo', 'bring', 'restore', 'check'] as const),
]);

/** One step, or one of several in a command, and how everything stood after it. */
interface Moved {
  step: number;
  part: Step;
  after: Moment;
}

/**
 * What nobody knows of a file that the step `by` removed. `mayGo`: whether it did. `since`: the steps
 * that may have made the file again.
 */
interface Doubt {
  by: number;
  mayGo: boolean;
  since: number[];
}

/** A check that began. */
export interface Ran {
  step: number;
  /** Its place among all single steps, and among the checks of one of them. */
  place: number;
  n: number;
  name: CheckName;
  check: Check;
  /** `unrun`: one before it failed, and it stands behind `&&`. */
  end: End | Unfinished | 'unrun';
  tests: number;
  /** Where it ran, when that was not the project itself. */
  in?: Place;
  saw: Files;
  /** The code of its whole command, and whether other steps or checks stand in that. */
  code: number;
  isAlone: boolean;
  /** Nothing ran behind it in its command, so that code is its own. */
  isLast: boolean;
  isChained: boolean;
  from: string;
  to: string;
  /** The runs whose numbers a page adds up, where it cannot tell them apart. */
  of?: readonly Ran[];
}

/** A commit that this session made, and the branch on which it did. */
export interface Saved {
  step: number;
  place: number;
  commit: Commit;
  branch?: string;
  at: string;
}

/** What a page knows of a run. */
interface Named {
  at: string;
  step?: string;
  check?: string;
  command?: string;
  where?: { name: string };
  counts?: Counts;
  runs?: number;
}

/** The name of the check that ran, as a page has it. */
export const shortName = ({ check, end }: Pick<Ran, 'check' | 'end'>) =>
  `${check.command.replace(/^(?:cd \S+ && )?(?:npx )?/, '')}${end === 'empty' ? NO_TESTS : ''}`;

export const NOT_KNOWN = 'no result recorded';
const isInProject = (path: string) => path.startsWith(`${CWD}/`);

export class PageTruth {
  readonly session: Session;
  readonly steps: readonly Played[];
  readonly times: Recorded['times'];
  /** What another session changed in this folder, each file with its last time. */
  readonly theirs: Recorded['others'];
  /** When something of the session was recorded last. What Salidium looks up itself is not of it. */
  readonly last: string;
  readonly paused?: string;
  /** When the first step began, and when the last one was over. */
  readonly work: { from?: string; to?: string };
  /** When the person asked, once for each request. */
  readonly asked: readonly string[];
  /** The calls of which the record has more than that, so that they surely began. */
  readonly #begun = new Set<string>();
  readonly begin: Moment;
  readonly end: Moment;
  readonly line: readonly Moved[];
  readonly runs: readonly Ran[];
  /** The same with the checks of a command that did not get their turn. */
  readonly checks: readonly Ran[];
  /** Those in the project, and those in the other one. */
  readonly commits: readonly Saved[];
  readonly elsewhere: readonly Saved[];
  /** The files of the project that this session wrote itself, each with all steps that did. */
  readonly written = new Map<string, Moved[]>();
  /** The files that a record names as changed, each with the steps. */
  readonly recorded = new Map<string, number[]>();
  /** The commands with a list of the files that they changed. */
  readonly #listed = new Set<number>();

  constructor(session: Session, { times, events, others, paused }: Omit<Recorded, 'now'>) {
    this.session = session;
    this.times = times;
    this.theirs = others;
    this.paused = paused;
    this.last = events.findLast(({ kind }) => kind !== 'git.snapshot')?.ts ?? '';
    const calls = events.flatMap((one) => (one.kind === 'tool.called' ? [one] : []));
    const ends = calls.map(({ callId, ts }) => {
      const own = events.findLast((one) => 'callId' in one && one.callId === callId);
      // One without an end is over with its turn.
      const over = events.find((one) => one.kind === 'turn.ended' && one.ts > ts);
      return (own?.kind === 'tool.called' ? over?.ts : own?.ts) ?? ts;
    });
    this.work = { from: calls[0]?.ts, to: ends.sort().at(-1) };
    this.asked = events.flatMap((one) => (one.kind === 'turn.started' ? one.ts : []));
    this.steps = played(session);
    this.begin = this.steps[0]?.before ?? new Folder(session.ahead).now;
    this.end = this.steps.at(-1)?.after ?? this.begin;
    this.line = this.steps.flatMap(({ step, done, after }, i) =>
      step.do === 'together'
        ? step.steps.map((part, n) => ({ step: i, part, after: done.along?.[n] ?? after }))
        : [{ step: i, part: step, after }],
    );
    this.checks = this.line.flatMap(({ step, part }, place) =>
      part.do === 'check' && part.end !== 'refused' ? this.#runsOf(step, place, part) : [],
    );
    this.runs = this.checks.filter(({ end }) => end !== 'unrun');
    const saved = (from: 'head' | 'other') =>
      this.line.flatMap(({ step, part, after }, place): Saved[] => {
        if (part.do !== 'commit' || after[from] === this.before(place)[from]) return [];
        const branch = from === 'head' ? after.branch : 'main';
        return [{ step, place, commit: after[from], branch, at: times[step]?.to ?? '' }];
      });
    this.commits = saved('head');
    this.elsewhere = saved('other');
    this.line.forEach((one, place) => {
      const { part } = one;
      if (!WRITES.has(part.do) || (part.do === 'check' && part.whose)) return;
      for (const { path } of changes(this.before(place).files, one.after.files))
        if (isInProject(path)) this.written.set(path, [...(this.written.get(path) ?? []), one]);
    });
    for (const event of events) {
      if (event.kind === 'tool.completed' || (event.kind === 'tool.failed' && !event.maybeRefused))
        this.#begun.add(event.callId);
      if (event.kind !== 'tool.completed') continue;
      const { result, callId } = event;
      const list = result.kind === 'command' ? result.changed?.files : undefined;
      if (list) this.#listed.add(stepOf(callId));
      for (const { path, applied } of result.kind === 'fileChanges' ? result.changes : (list ?? []))
        if (applied) this.recorded.set(path, [...(this.recorded.get(path) ?? []), stepOf(callId)]);
    }
  }

  #runsOf(step: number, place: number, part: Part & { do: 'check' }): Ran[] {
    const { step: whole, done } = this.steps[step] as Played;
    const { saw = new Map(), code, ran = 1 } = done;
    return [part, ...(part.and ?? [])].map(({ run: name, end }, n) => ({
      ...{ step, place, n, name, saw, code, check: CHECKS[name], tests: testsOf(step, n) },
      end: n < ran ? end : 'unrun',
      ...(part.in ? { in: part.in } : {}),
      isAlone: whole.do === 'check' && !part.and,
      isLast: n === ran - 1 && this.line[place + 1]?.step !== step,
      isChained: !!part.and,
      from: this.times[step]?.from ?? '',
      to: this.times[step]?.to ?? '',
    }));
  }

  /** Whether a record shows that a step began. A program can ask the person before it does. */
  hasBegun(step: number): boolean {
    return this.#begun.has(`c${step}`);
  }

  /** How everything stood before a single step. */
  before(place: number): Moment {
    return this.line[place - 1]?.after ?? this.begin;
  }

  /** Whether this session itself wrote a file from a place on. */
  wroteAfter(path: string, from: number): boolean {
    return !!this.written.get(path)?.some((one) => this.line.indexOf(one) >= from);
  }

  /** The last single step from one place to another that gave a file other bytes. */
  lastChange(path: string, from = 0, to = this.line.length - 1): Moved | undefined {
    return this.line.findLast(
      ({ after }, place) =>
        place >= from &&
        place <= to &&
        after.files.get(path) !== this.before(place).files.get(path),
    );
  }

  /**
   * The run that a page means: by its step, or by its time where it has only that. Several test runs
   * of one command stand there as one, with the name of the last, which may not have run.
   */
  ran({ step, at, check = '', command = '', where, counts, runs }: Named): Ran | undefined {
    const all = this.runs.filter((one) =>
      step === undefined ? one.from === at || one.to === at : one.step === stepOf(step),
    );
    const of = all.filter((one) => one.check.kind === 'test');
    const printed = of.filter((one) => /\d/.test(this.resultsOf(one)[0] ?? ''));
    const last = printed.at(-1);
    if (last && of.length > 1 && (runs || check.includes(' and '))) {
      const tests = printed.reduce((sum, one) => sum + one.tests, 0);
      return { ...last, tests, of, isAlone: of.length === all.length };
    }
    const named = all.filter((one) => one.check.command.endsWith(check));
    const total = (counts?.passed ?? 0) + (counts?.failed ?? 0);
    // Two of one name ran in different folders, and no two print the same number of tests. Where none
    // is printed, a page may put another folder before the right one.
    const isThere = ({ check: { folder } }: Ran) =>
      (where?.name ?? '').endsWith(folder.slice(CWD.length + 1));
    return (
      named.find((one) => one.tests === total) ??
      named.filter(isThere).sort((a, b) => b.check.folder.length - a.check.folder.length)[0] ??
      named[0] ??
      this.checks.find((one) => one.step === all[0]?.step && one.check.command.endsWith(check)) ??
      all.findLast((one) => `${check} ${command}`.includes(shortName(one))) ??
      (all.length === 1 ? all[0] : undefined)
    );
  }

  /** The files that a run looked at and that have other bytes at the end, and how they got them. */
  others(ran: Ran): ReadonlyMap<string, Way> {
    const paths = new Set([...ran.saw.keys(), ...this.end.files.keys()]);
    const isOther = (path: string) =>
      looksAt(ran.check, path) && ran.saw.get(path) !== this.end.files.get(path);
    return new Map([...paths].filter(isOther).map((path) => [path, this.#wayOf(ran, path)]));
  }

  #wayOf(ran: Ran, path: string): Way {
    const now = this.end.files.get(path);
    const stood = [this.begin, ...this.line.slice(0, ran.place).map(({ after }) => after)];
    if (now === undefined) return 'deleted';
    if (!stood.some(({ files }) => files.get(path) === now)) return 'later';
    if (ran.in) return this.#isBroken(ran.in) ? 'broken' : ran.in;
    if (this.#isProven(ran, path)) return 'tried';
    const way = this.#gotBack(path, ran.place) ?? 'later';
    if (way === 'stash' && this.#isAlone(ran, path)) return 'alone';
    return way === 'commit' && !this.#isLeft(ran) ? 'restored' : way;
  }

  /** Whether a change that a run did not see had been put aside as one file and not as a whole. */
  #isAlone({ place }: Ran, path: string): boolean {
    const aside = this.before(place).asides.findLast(({ tracked }) => tracked.has(path));
    const put = this.line.find(({ after }) => aside && after.asides.includes(aside))?.part;
    return put?.do === 'stash' && !!put.what && put.what !== 'new';
  }

  /** Whether the commit on which it ran was left again for one from before. */
  #isLeft({ place }: Ran): boolean {
    const { head } = this.before(place);
    const heads = [this.begin, ...this.line.slice(0, place).map(({ after }) => after)];
    return this.line
      .slice(place)
      .some(
        ({ part, after }) =>
          part.do === 'switch' &&
          after.head !== head &&
          heads.some((one) => one.head === after.head),
      );
  }

  #isBroken(place: Place): boolean {
    return this.line.some(({ part }) => part.do === 'copy' && part.to === place && !!part.broken);
  }

  /** Whether the command of a run changed a file before it, and took that back behind it. */
  isTried(ran: Ran, path: string): boolean {
    const was = this.steps[ran.step]?.before.files.get(path);
    const from = this.line.findIndex(({ step }) => step === ran.step);
    const by = this.lastChange(path, from, ran.place - 1)?.part.do;
    const isBack = this.line
      .slice(ran.place + 1)
      .some(({ step, after }) => step === ran.step && after.files.get(path) === was);
    return !ran.in && ran.saw.get(path) !== was && isBack && !!by && WRITES.has(by);
  }

  /**
   * The proofs that the plan takes, because words that look turned round often are not. A copy that
   * the command made came back. Or `sed` did it, the command has a list of what it changed, and the
   * file is not in it: then the words were turned round, or an earlier list shows that Git knows the
   * file. A command that changed nothing in the end has no list.
   */
  #isProven(ran: Ran, path: string): boolean {
    if (!this.isTried(ran, path)) return false;
    const does = (what: Part['do']) =>
      this.line.some(
        ({ step, part }) =>
          step === ran.step && part.do === what && 'file' in part && FILES[part.file] === path,
      );
    if (does('keep') && does('bring')) return true;
    const lists = this.recorded.get(path)?.filter((step) => this.#listed.has(step)) ?? [];
    const isLeftOut = this.#listed.has(ran.step) && !lists.includes(ran.step);
    return isLeftOut && does('sed') && (does('undo') || lists.some((step) => step < ran.step));
  }

  /**
   * How a file got its last bytes, when a step gave it older ones. What Git takes away and brings
   * back is as it was, so then the step before that did it. What another session wrote is new.
   */
  #gotBack(path: string, from = 0): Way | undefined {
    const bytes = ({ files }: Moment) => files.get(path);
    const isTheirs = (part: Step) => part.do === 'theirs' || (part.do === 'check' && !!part.whose);
    const steps = this.line.filter(
      ({ part, after }, place) =>
        place >= from && !isTheirs(part) && bytes(after) !== bytes(this.before(place)),
    );
    const last = steps.at(-1);
    const own = steps.findLast(({ part }) => WRITES.has(part.do));
    const put = steps.findLast(({ part }) => part.do !== 'switch');
    const isIt = (one: Moved | undefined) => one && last && bytes(one.after) === bytes(last.after);
    return WAYS[[own, put, last].find(isIt)?.part.do ?? 'edit'];
  }

  /**
   * How it came that a run says nothing about any moment that the session left behind. `isNamed`: the
   * files of which a reader knows that they changed since.
   */
  asideOf(ran: Ran, isNamed: (path: string) => boolean = () => false): Way | undefined {
    const isAside = ([path, way]: [string, Way]) => !FOR_GOOD.includes(way) && !isNamed(path);
    return [...this.others(ran)].find(isAside)?.[1];
  }

  /** Whether a run saw the files without changes that lay in `git stash` then. */
  isWithout({ place, saw }: Ran): boolean {
    return this.before(place).asides.some(({ tracked, fresh }) =>
      [...tracked, ...fresh].some(([path, text]) => saw.get(path) !== text),
    );
  }

  /**
   * Whether a page may tell a run apart: it looked at something that was there only for a while, or
   * at another place. That holds as well when the files changed once more since.
   */
  mayStandApart(ran: Ran): boolean {
    return (
      !!ran.in ||
      this.#isLeft(ran) ||
      this.isWithout(ran) ||
      this.asideOf(ran) !== undefined ||
      [...ran.saw.keys()].some((path) => this.isTried(ran, path))
    );
  }

  /** How a file that this session wrote got its old bytes again, from a place on. */
  wayBack(path: string, from?: number): Way {
    return this.#gotBack(path, from) ?? 'undone';
  }

  /**
   * The steps of Git that take back what changed in a file, after its last change that a record
   * shows, or its last one when no record shows any. None when the file has that change at the end.
   */
  takenBy(path: string, isIn: (one: Moved) => boolean = () => true): Moved[] {
    const was = (one: Moved) => this.before(this.line.indexOf(one)).files.get(path);
    const is = (one: Moved | undefined) => one?.after.files.get(path);
    const steps = this.line.filter(isIn);
    const takes = ({ part }: Moved) =>
      (part.do === 'restore' && FILES[part.file] === path) ||
      (part.do === 'stash' && (!part.what || part.what === 'new' || FILES[part.what] === path));
    const own = steps.filter(
      (one) => WRITES.has(one.part.do) && one.part.do !== 'restore' && was(one) !== is(one),
    );
    const last = own.findLast(({ step }) => this.recorded.get(path)?.includes(step)) ?? own.at(-1);
    const [first] = own;
    if (!first || !last) return [];
    const now = is(steps.at(-1));
    // The agent may have taken it back itself before, and Git had nothing left to do.
    const isThere = now === is(last) && now !== was(first);
    return isThere ? [] : steps.slice(steps.indexOf(last) + 1).filter(takes);
  }

  /**
   * What no record tells of a file that a command removed after its last change: whether it did, when
   * that was on a condition, and whether a script has written the file since. Git brings it back when
   * it does, and else it lists the file as deleted.
   */
  doubtOf(path: string, isIn: (one: Moved) => boolean = () => true): Doubt | undefined {
    const steps = this.line.filter(isIn);
    const at = steps.findLastIndex(
      ({ part }) =>
        WRITES.has(part.do) &&
        part.do !== 'restore' &&
        'file' in part &&
        !!part.file &&
        FILES[part.file] === path,
    );
    const [by, ...later] = at < 0 ? [] : steps.slice(at);
    if (by?.part.do !== 'remove') return undefined;
    const isBack = (one: Moved) =>
      !this.before(this.line.indexOf(one)).files.has(path) && one.after.files.has(path);
    const since = later.filter((one) => one.part.do === 'script' || isBack(one));
    const mayGo = !!by.part.when && !later.some(isBack);
    if (!mayGo && since.length === 0) return undefined;
    return { by: by.step, mayGo, since: since.map(({ step }) => step) };
  }

  /** What a record shows of a result. Each of them is right, and the first says the most. */
  resultsOf(ran: Ran): readonly string[] {
    const { name, end, tests, code, isLast, isChained } = ran;
    const { kind } = ran.check;
    const numbers = `${tests}\u00a0passed`;
    // Its words may stand there, but the code of its command is the one of another step.
    const orNot = isLast ? [] : [NOT_KNOWN];
    switch (end) {
      case 'pass':
        // Its numbers may be those of another run of tests in its command.
        if (kind === 'test') return isChained && !isLast ? [numbers, 'passed'] : [numbers];
        return ['passed', ...orNot];
      case 'fail':
        return kind === 'test'
          ? [`${tests - 1}\u00a0passed, 1\u00a0failed`]
          : ['1\u00a0failed', 'failed', ...orNot];
      case 'odd':
        if (kind === 'test') return [numbers];
        // A build printed that it is done, and nobody can see its code any more.
        return isLast ? ['failed'] : [NOT_KNOWN, ...(kind === 'build' ? ['passed'] : [])];
      case 'hung':
        return [numbers, NOT_KNOWN];
      case 'hiddenPass':
        // A script that printed nothing does not say what it checked.
        return isChained && code === 0 && name !== 'script' ? ['passed'] : [NOT_KNOWN];
      default:
        return [NOT_KNOWN];
    }
  }

  shows(ran: Ran): 'passed' | 'failed' | 'nothing' {
    const [first = ''] = this.resultsOf(ran);
    if (first === NOT_KNOWN || ran.end === 'hung') return 'nothing';
    return first.endsWith('failed') ? 'failed' : 'passed';
  }

  /** Whether a commit of this session holds a change of a file. */
  isSaved(path: string): boolean {
    return this.commits.some(
      ({ commit: { files, parent } }) => files.get(path) !== parent?.files.get(path),
    );
  }

  /** The lines of a file that differ between the beginning and another moment. */
  linesOf(path: string, { files }: Pick<Moment, 'files'> = this.end) {
    const [before, after] = [this.begin.files, files].map(
      (all) => all.get(path)?.split('\n') ?? [],
    );
    const only = (one: string[] = [], other: string[] = []) =>
      one.filter((line) => line && !other.includes(line)).length;
    return { added: only(after, before), removed: only(before, after) };
  }

  /** The steps of a request, counted from 0. */
  stepsIn(turn: number): number[] {
    let at = 0;
    return this.session.steps.flatMap((step, i) => {
      if (step.do === 'turn') at += 1;
      return at === turn ? [i] : [];
    });
  }

  /** What the agent said at the end of its last turn. */
  get answer(): Answer {
    const { steps } = this.session;
    const said = steps
      .slice(steps.findLastIndex((one) => one.do === 'turn') + 1)
      .findLast((one) => one.do === 'say');
    return ANSWERS.find(({ text }) => text === said?.text) ?? { text: said?.text ?? SAID };
  }

  /** The step that began or ended at a time of the clock. */
  stepAt(clock: string | undefined): number {
    return this.times.findIndex(({ from, to }) =>
      [from, to].some((time) => time.slice(11, 16) === clock),
    );
  }

  /** The files outside of the project that a record names as changed. */
  get outside(): string[] {
    return [...this.recorded.keys()].filter((path) => !isInProject(path));
  }

  /** Those that only the words of the command name that changed them. */
  get perhapsOutside(): string[] {
    const named = this.steps.flatMap(({ done: { command = '' }, before, after }) =>
      changes(before.files, after.files).flatMap(({ path }) =>
        isInProject(path) || !command.includes(path) ? [] : path,
      ),
    );
    return [...new Set(named)].filter((path) => !this.recorded.has(path));
  }
}
