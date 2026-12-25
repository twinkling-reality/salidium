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
  looksAt,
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
 * `deleted`. In all other cases they are older than the run: the change that it saw was taken back,
 * or put `aside` for good, or the run looked at something that was there only for a while or in
 * another place.
 */
export type Way = 'later' | 'deleted' | 'undone' | 'aside' | 'stash' | 'commit' | Place;
const FOR_GOOD: readonly Way[] = ['later', 'deleted', 'aside'];
const WAYS: { readonly [step in Step['do']]?: Way } = {
  undo: 'undone',
  bring: 'undone',
  restore: 'undone',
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

/** A check that began. */
export interface Ran {
  step: number;
  /** Its place among all single steps. */
  place: number;
  name: CheckName;
  check: Check;
  end: End | Unfinished;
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
}

/** A commit that this session made in the project. */
interface Saved {
  step: number;
  place: number;
  commit: Commit;
  at: string;
}

/** What a page knows of a run. */
interface Named {
  at: string;
  step?: string;
  check?: string;
  command?: string;
}

/** The name of a check, as a page has it. */
export const shortName = ({ command }: Check) => command.replace(/^(?:cd \S+ && )?(?:npx )?/, '');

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
  readonly begin: Moment;
  readonly end: Moment;
  readonly line: readonly Moved[];
  readonly runs: readonly Ran[];
  readonly commits: readonly Saved[];
  /** The files of the project that this session wrote itself, each with all steps that did. */
  readonly written = new Map<string, Moved[]>();
  /** The files that a record names as changed, each with the steps. */
  readonly recorded = new Map<string, number[]>();

  constructor(session: Session, { times, events, others }: Omit<Recorded, 'now'>) {
    this.session = session;
    this.times = times;
    this.theirs = others;
    this.last = events.findLast(({ kind }) => kind !== 'git.snapshot')?.ts ?? '';
    this.steps = played(session);
    this.begin = this.steps[0]?.before ?? new Folder(session.ahead).now;
    this.end = this.steps.at(-1)?.after ?? this.begin;
    this.line = this.steps.flatMap(({ step, done, after }, i) =>
      step.do === 'together'
        ? step.steps.map((part, n) => ({ step: i, part, after: done.along?.[n] ?? after }))
        : [{ step: i, part: step, after }],
    );
    this.runs = this.line.flatMap(({ step, part }, place) =>
      part.do === 'check' && part.end !== 'refused' ? this.#runsOf(step, place, part) : [],
    );
    this.commits = this.line.flatMap(({ step, part, after }, place) =>
      part.do === 'commit' && part.what !== 'other' && after.head !== this.before(place).head
        ? [{ step, place, commit: after.head, at: times[step]?.to ?? '' }]
        : [],
    );
    this.line.forEach((one, place) => {
      const { part } = one;
      if (!WRITES.has(part.do) || (part.do === 'check' && part.whose)) return;
      for (const { path } of changes(this.before(place).files, one.after.files))
        if (isInProject(path)) this.written.set(path, [...(this.written.get(path) ?? []), one]);
    });
    for (const event of events) {
      if (event.kind !== 'tool.completed') continue;
      const { result, callId } = event;
      const list = result.kind === 'command' ? result.changed?.files : undefined;
      for (const { path, applied } of result.kind === 'fileChanges' ? result.changes : (list ?? []))
        if (applied) this.recorded.set(path, [...(this.recorded.get(path) ?? []), stepOf(callId)]);
    }
  }

  #runsOf(step: number, place: number, part: Part & { do: 'check' }): Ran[] {
    const { step: whole, done } = this.steps[step] as Played;
    const { saw = new Map(), code, ran = 1 } = done;
    const checks = [part, ...(part.and ?? [])].slice(0, ran);
    return checks.map(({ run: name, end }, n) => ({
      ...{ step, place, name, end, saw, code, check: CHECKS[name], tests: testsOf(step, n) },
      ...(part.in ? { in: part.in } : {}),
      isAlone: whole.do === 'check' && !part.and,
      isLast: n === ran - 1 && this.line[place + 1]?.step !== step,
      isChained: !!part.and,
      from: this.times[step]?.from ?? '',
      to: this.times[step]?.to ?? '',
    }));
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
  ran({ step, at, check = '', command = '' }: Named): Ran | undefined {
    const all = this.runs.filter((one) =>
      step === undefined ? one.from === at || one.to === at : one.step === stepOf(step),
    );
    return (
      all.find((one) => one.check.command.endsWith(check)) ??
      all.findLast((one) => `${check} ${command}`.includes(shortName(one.check))) ??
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
    if (ran.in && ran.saw.get(path) !== this.before(ran.place).files.get(path)) return ran.in;
    return this.#gotBack(path, ran.place) ?? 'later';
  }

  /**
   * How a file got its last bytes, when a step gave it older ones. What Git takes away and brings
   * back is as it was, so then the step before that did it.
   */
  #gotBack(path: string, from = 0, to = this.line.length - 1): Way | undefined {
    const bytes = ({ files }: Moment) => files.get(path);
    const steps = this.line.filter(
      ({ after }, place) =>
        place >= from && place <= to && bytes(after) !== bytes(this.before(place)),
    );
    const last = steps.at(-1);
    const own = steps.findLast(({ part }) => WRITES.has(part.do));
    const put = steps.findLast(({ part }) => part.do !== 'switch');
    const isIt = (one: Moved | undefined) => one && last && bytes(one.after) === bytes(last.after);
    return WAYS[[own, put, last].find(isIt)?.part.do ?? 'edit'];
  }

  /** How it came that a run says nothing about any moment that the session left behind. */
  asideOf(ran: Ran): Way | undefined {
    return [...this.others(ran).values()].find((way) => !FOR_GOOD.includes(way));
  }

  /** How a file that this session wrote got its old bytes again, between two places. */
  wayBack(path: string, from?: number, to?: number): Way {
    return this.#gotBack(path, from, to) ?? 'undone';
  }

  /** What a record shows of a result. Each of them is right, and the first says the most. */
  resultsOf({ check: { kind }, end, tests, code, isLast, isChained }: Ran): readonly string[] {
    const numbers = `${tests}\u00a0passed`;
    // Its words may stand there, but the code of its command is the one of another step.
    const orNot = isLast ? [] : [NOT_KNOWN];
    switch (end) {
      case 'pass':
        return kind === 'test' ? [numbers] : ['passed', ...orNot];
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
        return isChained && code === 0 ? ['passed'] : [NOT_KNOWN];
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
}
