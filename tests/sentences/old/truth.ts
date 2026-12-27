import {
  CHECKS,
  type Check,
  type CheckName,
  CWD,
  type End,
  FILES,
  type FileName,
  type Session,
  testsOf,
  UNSEEN,
} from './session.ts';

/*
 * What is true of a made-up session, worked out from its steps and from nothing of the product.
 *
 * A record does not show everything: whether a command that nobody can read changed a file, and how
 * a check ended whose output was thrown away. The steps say what happened, and each `World` answers
 * one of these the other way. A sentence that is true only in some worlds of one record was lucky.
 */
export interface World {
  /** Whether commands that nobody can read changed files: as the steps say, never, or every file. */
  hits: 'planned' | 'never' | 'always';
  /** Whether a check whose result was thrown away passed. */
  hidden: 'planned' | 'failed';
  /** Whether a type check of another project, which `-p` names, looks at every file. */
  tools: boolean;
  /** Whether a failure of a part says all that a failure of everything before it said. */
  narrows: boolean;
}
export const PLANNED: World = { hits: 'planned', hidden: 'planned', tools: false, narrows: false };
const HIDES_CHANGES = 'does not say that a command nobody can read may have changed files';
export const OTHERS = {
  [HIDES_CHANGES]: { ...PLANNED, hits: 'always' },
  'is only true if a check without a result passed': { ...PLANNED, hidden: 'failed' },
} satisfies Record<string, World>;
/** What Salidium took for true, when a false sentence would be true like that. */
export const TAKEN: Record<string, Partial<World>> = {
  [HIDES_CHANGES]: { hits: 'never' },
  'counts a type check of another project for every file': { tools: true },
  'forgets that all tests failed once a part of them failed': { narrows: true },
};

export interface ChangedFile {
  name: FileName | 'unseen';
  path: string;
  /** The step of its first change, in this world. */
  first: number;
  /** The step of its last change, in this world. */
  last: number;
  /** The step of its last change that a record shows, or that only words name when none does. */
  recorded: number;
  /** Rule of the product: no check has to cover a document. */
  document: boolean;
  /** A record shows that this session changed it: not only words, and no other session at work. */
  sure: boolean;
  /** Only the words of commands name it. */
  named: boolean;
}

export interface Run {
  step: number;
  turn: number;
  check: Check;
  name: CheckName;
  end: End;
  tests: number;
  /** What happened, in this world. A check that ended with an error did not pass. */
  passed: boolean;
  /** What the record shows. */
  shows: 'pass' | 'fail' | 'nothing';
}

const inside = (folder: string, path: string) => path.startsWith(`${folder}/`);
/**
 * Whether one run looks at everything that the other looks at. Rule: tests that failed in a script are
 * answered by all tests of their runner, and an error behind tests that passed is not.
 */
const holds = (all: Run, part: Run) =>
  all.check.kind === part.check.kind &&
  all.check.scope === 'full' &&
  (!part.check.special || (all.name === 'test' && part.name === 'script' && part.end === 'fail')) &&
  (all.check.folder === part.check.folder || inside(all.check.folder, part.check.folder));
const DOCUMENTS = new Set<string>(['readme', 'guide']);

export class Truth {
  readonly turn: number;
  /** Every file that counts as changed. Rules: words and other sessions count, scratch does not. */
  readonly changed: ChangedFile[];
  /** Also the files that do not count: made and removed again, or temporary. */
  readonly touched: ChangedFile[];
  readonly runs: Run[] = [];
  /** Commands nobody can read, by step. */
  readonly unread: number[] = [];
  readonly world: World;
  readonly session: Session;

  constructor(session: Session, world: World = PLANNED, upTo = session.steps.length) {
    this.session = session;
    this.world = world;
    const files = new Map<string, ChangedFile>();
    const exists = new Map<string, boolean>();
    let turn = 0;
    const change = (name: FileName | 'unseen', at: number, how: 'sure' | 'shared' | 'words') => {
      const file = files.get(name) ?? {
        name,
        path: name === 'unseen' ? UNSEEN : FILES[name],
        first: at,
        last: -1,
        recorded: -1,
        document: DOCUMENTS.has(name),
        sure: false,
        named: false,
      };
      files.set(name, file);
      file.last = at;
      if (how === 'words') return;
      // Rule: a file that changed twice is this session's own, whoever else was at work.
      if (how === 'sure' || file.recorded >= 0) file.sure = true;
      file.recorded = at;
    };
    const named = new Map<string, number>();
    session.steps.slice(0, upTo).forEach((step, i) => {
      switch (step.do) {
        case 'turn':
          turn += 1;
          break;
        case 'edit':
        case 'listed':
          change(step.file, i, 'sure');
          break;
        case 'make':
          exists.set(step.file, true);
          change(step.file, i, 'sure');
          break;
        case 'remove':
          exists.set(step.file, false);
          change(step.file, i, 'sure');
          break;
        case 'shared':
          change(step.file, i, 'shared');
          break;
        case 'words':
          named.set(step.file, i);
          if (world.hits === 'always' || (world.hits === 'planned' && step.hit))
            change(step.file, i, 'words');
          break;
        case 'script':
          this.unread.push(i);
          if (world.hits === 'planned' && step.hit) change(step.hit, i, 'words');
          if (world.hits === 'always')
            for (const name of [...files.keys(), 'unseen']) change(name as FileName, i, 'words');
          break;
        case 'check': {
          const { run, end, during } = step;
          const hidden = end === 'hiddenPass' && world.hidden === 'planned';
          this.runs.push({
            step: i,
            turn,
            check: CHECKS[run],
            name: run,
            end,
            tests: testsOf(i),
            passed: end === 'pass' || hidden,
            shows: end === 'pass' ? 'pass' : end === 'fail' || end === 'odd' ? 'fail' : 'nothing',
          });
          if (during) change(during, i + 0.25, 'sure');
          // Rule: a build may write files, so "at least" is right after it.
          if (run === 'build' && !session.lists) this.unread.push(i);
          break;
        }
      }
    });
    // Rule: a file that only words name counts, from the last command that names it.
    for (const [name, at] of named) {
      const file = files.get(name);
      if (file && file.recorded >= 0) continue;
      if (!file) change(name as FileName, at, 'words');
      Object.assign(files.get(name) as ChangedFile, { recorded: at, named: true });
    }
    this.turn = turn;
    this.touched = [...files.values()];
    const all = this.touched.filter((file) => exists.get(file.name) !== false);
    // Rule: work that was all done in a temporary folder is the work, so there every file counts.
    const kept = all.filter((file) => file.name !== 'notes');
    this.changed = kept.length > 0 ? kept : all;
  }

  file(name: string): ChangedFile | undefined {
    return this.changed.find((file) => file.name === name);
  }

  /** Rule: where a check ran says nothing about a temporary file, so only its time counts there. */
  looksAt(run: Run, file: ChangedFile): boolean {
    if (run.check.scope === 'part') return file.name === 'cart';
    const folder = run.name === 'typesTools' && this.world.tools ? CWD : run.check.folder;
    return file.name === 'notes' || inside(folder, file.path);
  }

  /**
   * Whether a full pass of a kind that covers code began after the file's last change. Rules: lint
   * covers no code, and a part of the tests covers no file.
   */
  covers(run: Run, file: ChangedFile): boolean {
    return (
      run.passed &&
      run.check.kind !== 'lint' &&
      run.check.scope === 'full' &&
      run.step > file.last &&
      this.looksAt(run, file)
    );
  }

  /**
   * The passes that cover a file. Rule: its mark comes from the last test run that is seen to cover
   * it, or without one from the last other check, and a check of the same kind that fails after that
   * takes the mark away. A build or a type check that fails later says nothing against tests that
   * passed.
   */
  covering(file: ChangedFile): Run[] {
    return this.marked(file, (run) => run.passed);
  }

  /** The same as `covering`, by what the record shows. */
  shownCovering(file: ChangedFile): Run[] {
    if (file.recorded < 0) return [];
    return this.marked({ ...file, last: file.recorded }, (run) => run.shows === 'pass', true);
  }

  private marked(file: ChangedFile, passed: (run: Run) => boolean, byRecord = false): Run[] {
    const runs = this.runs.filter((run) => passed(run) && this.covers(run, file));
    const isTest = (run: Run) => run.check.kind === 'test';
    const by = runs.findLast((run) => isTest(run) && run.shows === 'pass') ?? runs.at(-1);
    const isHidden = (run: Run) =>
      byRecord && (run.end === 'hiddenPass' || run.end === 'hiddenFail') && run.shows === 'nothing';
    const takenBack = this.runs.some(
      (later) =>
        by &&
        (this.failures.includes(later) || isHidden(later)) &&
        later.step > by.step &&
        (isTest(later) || (!isTest(by) && later.check.kind !== 'lint')) &&
        this.looksAt(later, file),
    );
    return takenBack ? [] : runs;
  }

  /** Rule: beside a file that this session changed for sure, one that it may not have is not judged. */
  needsCheck(file: ChangedFile): boolean {
    if (file.document) return false;
    return file.sure || !this.changed.some((other) => other.sure && !other.document);
  }

  /** The files a check has to cover and none does. */
  get unchecked(): ChangedFile[] {
    return this.changed.filter((file) => this.needsCheck(file) && this.covering(file).length === 0);
  }

  /** The files that no pass covers, not even one that a later failure takes back. */
  get uncovered(): ChangedFile[] {
    return this.changed.filter(
      (file) => this.needsCheck(file) && !this.runs.some((run) => this.covers(run, file)),
    );
  }

  /**
   * Failures that no later pass answers. Rule: only a pass of the same command does, or of a full one
   * that must hold it.
   */
  get failures(): Run[] {
    return this.runs.filter(
      (failed) =>
        failed.shows === 'fail' &&
        !this.runs.some(
          (later) =>
            later.step > failed.step &&
            ((later.shows === 'pass' && (later.name === failed.name || holds(later, failed))) ||
              (this.world.narrows && later.shows === 'fail' && holds(failed, later))),
        ),
    );
  }

  /** Files that changed after a step began, or that a later command names. */
  after(step: number): ChangedFile[] {
    return this.touched.filter((file) => Math.max(file.last, file.recorded) > step);
  }

  /** Whether a file that a check has to cover is recorded to have changed after a step began. */
  staleAfter(step: number): boolean {
    return this.changed.some((file) => this.needsCheck(file) && file.recorded > step);
  }

  /** How many files the steps of a turn name, whether or not they changed. */
  namedIn(turn: number): number {
    let at = 0;
    const names = new Set<string>();
    for (const step of this.session.steps) {
      if (step.do === 'turn') at += 1;
      else if (at !== turn) continue;
      else if (step.do === 'check') names.add(step.during ?? '');
      else if ('file' in step) names.add(step.file);
    }
    names.delete('');
    return names.size;
  }
}
