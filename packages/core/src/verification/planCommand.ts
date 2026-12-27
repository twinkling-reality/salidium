import { Changes, type CommandWrites, isOfShell, type Touch } from '../shell/changes.ts';
import {
  END,
  isOnlyValues,
  isToldWhole,
  type Joint,
  LOST,
  literally,
  type Node,
  nodesOf,
  OPEN,
  plain,
  readShell,
  type Script,
  SET,
  STAR,
  TEMPORARY,
  VAR,
  type Word,
} from '../shell/readShell.ts';
import {
  checkOf,
  type Filter,
  type GitWork,
  gitWords,
  gitWorkOf,
  isDirect,
  type PlannedCheck,
  type Shown,
  type Started,
  startedBy,
} from './checkTable.ts';
import { blame, type Complaint, complains, type Fate } from './complaints.ts';
import { resolveFolder } from './folders.ts';
import { withRounds } from './loopOverNames.ts';
import { least, RECORD, type Stream, type Streams, WhereShown } from './whereShown.ts';
import { hasOwnWords, installs, mayTell, type Tells } from './whoPrinted.ts';

/*
 * What a command does, as far as the results of its checks go: its steps, how each of them can end,
 * and what the shell does then. concludeChecks.ts holds this against what was recorded.
 *
 * `npm test || echo FAILED; git status` becomes a list of three steps: a check, `||`, a step that
 * prints FAILED, `;`, and a step that says so when it fails.
 *
 * The planner goes through the tree of readShell.ts in the order in which the shell runs it. What
 * one step leaves to the next, as a folder or `set -e`, stands in `Shell`. What holds for a part of
 * the command as a whole, as the pipe behind it, stands in `Around`.
 *
 * Where something is not known the plan says less and never guesses. A plan that promises too much
 * makes a wrong verdict, and one that promises too little only an open one.
 *
 * The state keeps the plan of a long command, so a plan is plain data.
 */

export type Plan = {
  id?: number;
  /** Which of the works it is: what it changes itself, or the file into which all of it prints. */
  work?: number;
  /** How it ended, because the record shows that the step behind its `&&` or `||` ran. */
  went?: 'ok' | 'bad';
} & (
  | Step
  | Leave
  | { is: 'list'; items: PlanItem[] }
  /** `anyFails`: `set -o pipefail` holds. */
  | { is: 'pipe'; parts: Plan[]; anyFails?: true }
  /**
   * `( )`, `bash -c` and `$( )`. `own`: a shell that the command starts itself, in which `set -e`
   * holds in any case. `loose`: a trap may end it otherwise.
   */
  | { is: 'shell'; body: Plan; own?: true; loose?: true }
  | { is: 'call'; body: Plan }
  | { is: 'not'; body: Plan }
  | { is: 'if'; arms: Array<{ test: Plan; body: Plan }>; other?: Plan }
  /** `once`: it goes round at least once. */
  | { is: 'loop'; test?: Plan; until?: true; body: Plan; once?: true }
  /** `all`: one of its arms fits whatever is asked. */
  | { is: 'case'; arms: Plan[]; all?: true }
);

export interface PlanItem {
  plan: Plan;
  joint: Joint;
  /** `set -e` ends the shell when this fails. Claude Code starts zsh in a way that makes it do nothing. */
  stops?: true;
}

/**
 * The status of what ran before, of a part of the plan, or the one that a step found and kept.
 * `mayBeEmpty`: only one of zsh and bash knows the name by which it is asked for, and nobody knows
 * which of them runs the command.
 */
export type Status = 'last' | { of: number; mayBeEmpty?: true } | { kept: number };

export interface Step {
  is: 'step';
  id?: number;
  ends: 'any' | 'ok' | 'bad';
  /** Which of the checks it is. */
  check?: number;
  work?: number;
  went?: 'ok' | 'bad';
  /** It waits for what runs beside it. */
  waits?: true;
  /**
   * A line that it prints, as a pattern in which a status stands as a group. `behind`: nobody can
   * tell when it prints it.
   */
  says?: { line: string; status?: Status; shown: Shown; behind?: true };
  /**
   * The line with which a package manager begins its script. `behind`: the lines of the scripts that
   * ran before it, when nothing else can have run one.
   */
  begins?: { line: string; behind?: string[] };
  /** A program that says so whenever it fails, where the record would show it. */
  loud?: string;
  /** The status that it keeps in a variable. */
  keeps?: Status;
  /** It may print a result that is none of a check of this command. */
  tells?: Tells;
  /** No result is among its words, or only one of a script that hangs on the packages it installs. */
  hasOwnWords?: 'always' | 'without scripts';
  /** The program of such a step, and those behind it in a pipe. */
  by?: string;
  through?: readonly Filter[];
  /** `[ $? -eq 0 ]`: it ends well when the status is, or is not, 0. */
  asks?: { status: Status; zero: boolean };
  /** The checks whose output it shows, in this order: `cat out.log`. */
  shows?: number[];
}

export interface Leave {
  is: 'leave';
  how: 'exit' | 'return' | 'break' | 'continue';
  code: 'ok' | 'bad' | 'any' | Status;
  number?: number;
}

/** A step that changes files, or may, or that commits or pushes. */
export interface Work extends CommandWrites {
  git?: GitWork;
  /** A check prints into it while it runs. */
  late?: true;
}

export interface CommandPlan {
  body: Plan;
  /** In the order in which they run. */
  checks: PlannedCheck[];
  works: Work[];
  /** The parts whose status a shell ends with: `npm test; code=$?; ls; exit $code`. */
  handed: number[];
  /** The same where the command asks for it: `npm test; code=$?; ls; [ $code -eq 0 ]`. */
  asked: number[];
  /** How many scripts a package manager or make runs that are no check. */
  scripts: number;
  /** Not all of it could be read, so nothing follows from it. */
  damaged: boolean;
  /** The shell complains of something, and nothing tells of which step. */
  lost?: true;
  /** Programs of which each complaint belongs to a step, so that the others did not complain. */
  explained?: string[];
  /** Claude Code tells an end of 1 like a success, because of the last program. */
  quiet?: true;
  /** What tells whether a file that was changed for a check is again what it was. */
  moments: Moment[];
}

/** A check or a work, in the order in which the command comes to them. */
export interface Moment {
  check?: number;
  work?: number;
  /** How often it happens is not known, or whether before its neighbour: in a loop, in a pipe. */
  loose?: true;
  /** It happens at any time: in the background, in a trap, or while all of a block prints. */
  beside?: true;
  /** The check that does this work itself. */
  of?: number;
  /** What it complains of does not come into the record. */
  mute?: true;
}

/** Where the record left out the middle of a long command. */
const HOLE = /\n… \[\d+ chars omitted by Salidium\] …\n/;

/**
 * A command with such a hole between its steps, where anything can have stood. What is behind it goes
 * on with a line of which nobody knows the beginning. In the text of a file it says nothing.
 */
function withoutMiddle(command: string): string | undefined {
  const [mark] = HOLE.exec(command) ?? [];
  if (mark === undefined) return undefined;
  const isInText = [...nodesOf(readShell(command))].some(
    ({ words, documents }) =>
      words.some(({ raw }) => raw.includes(mark)) ||
      documents.some(({ text }) => `\n${text}\n`.includes(mark)),
  );
  return isInText ? undefined : command.replace(mark, ' '.repeat(mark.length));
}

/** `from`: the folder of the session. `complaints`: what the record says did not happen. */
export function planCommand(
  recorded: string,
  from?: string,
  complaints: readonly Complaint[] = [],
): CommandPlan {
  const cut = withoutMiddle(recorded);
  const command = cut ?? recorded;
  const read = readShell(command);
  const tree = /\bfor\b/.test(command) ? withRounds(read) : read;
  const { fates, reached, lost, explained } = blame(tree, complaints);
  const planner = new Planner(command, tree, from || undefined, fates, reached);
  for (const { program } of complaints) planner.complaining.add(program);
  const planned = planner.all(tree);
  /** Zsh reads all of a text before it runs the first step of it. */
  const isUnread =
    !planner.hasTexts &&
    complaints.some(({ about, program }) => about === 'syntax' && program === 'zsh');
  const body: Plan = isUnread ? { is: 'step', ends: 'bad' } : planned;
  return {
    body: planner.isTrapped ? { is: 'shell', body, loose: true } : body,
    checks: planner.checks,
    works: planner.works,
    handed: planner.handed,
    asked: planner.asked,
    scripts: planner.scripts,
    moments: planner.moments,
    damaged: !isUnread && (tree.damaged || planner.isDamaged || cut !== undefined),
    ...(lost && !isUnread ? { lost } : {}),
    ...(explained.length > 0 ? { explained } : {}),
    ...(answersWithOne(tree) ? { quiet: true as const } : {}),
  };
}

/**
 * Whether Claude Code takes the last program of a command for one whose end of 1 is an answer and no
 * failure. It then tells it like a success, whichever step it came from.
 */
function answersWithOne({ items }: Script): boolean {
  const node = items.at(-1)?.node;
  // In brackets it tells the end as it is.
  if (!node || /^(?:shell|function)$/.test(node.kind)) return false;
  const part = node.parts.at(-1);
  if (node.kind !== 'step') return part !== undefined && answersWithOne(part);
  const { program = '', args = [] } = startedBy(node.words) ?? {};
  const name = nameIn(program);
  if (name === 'git') return /^(?:diff|grep)$/.test(gitWords(args.map(textOf))[0] ?? '');
  return /^(?:[ef]?grep|rg|find|diff|test|\[)$/.test(name);
}

const SHELL = /^(?:ba|z|da|k)?sh$/;
/** The first line of a script: `#!/bin/bash -e`, `#!/usr/bin/env -S bash -e`. */
const FIRST_LINE = /^#![ \t]*(?:\S*\/env[ \t]+(?:-S[ \t]+)?)?(\S+)([^\n]*)/;
const ASSIGNMENT = /^([A-Za-z_]\w*)(\+?)=/;
const ENDS_WELL = /^(?:echo|printf|print|export|unset|local|declare|readonly|typeset|umask)$/;
const SETS_NAMES = /^(?:export|local|declare|readonly|typeset)$/;
const RUNS_SCRIPTS = /^(?:npm|pnpm|yarn|bun|g?make)$/;
/** What stands there was hidden, or cut. */
const IS_HIDDEN = /\[contents suppressed|\[[A-Z_]+#\d+\]|…/;

const MAX_STEPS = 2000;
/** Functions that call functions, and shells in shells. */
const MAX_CALLS = 8;
/** Behind more scripts nobody asks whether each of them printed its name. */
const MAX_SCRIPTS = 50;
/** Of more names the oldest are forgotten, as each step gets a list of its own. */
const MAX_NAMES = 100;
/** A longer value is no path, and a longer line of `echo` a text. */
const MAX_VALUE = 500;
/** So much of the name of a program is kept. */
const MAX_NAME = 80;

const nameIn = (program: string) => program.slice(program.lastIndexOf('/') + 1);
const textOf = ({ text }: Word) => plain(text);

/** What a variable stands for: a text, or the status that it keeps. */
type Value = { text: string } | Exclude<Status, 'last'>;

/** What one step leaves to the next in the same shell. */
interface Shell {
  /** Null: the command names a folder that cannot be read. Undefined: that of the session is not known. */
  here: string | null | undefined;
  /** The folder before the last `cd`. */
  back: string | null | undefined;
  /** `set -e` */
  stops: boolean;
  pipefail: boolean;
  functions: ReadonlyMap<string, Script>;
  known: ReadonlyMap<string, Value>;
  /** Variables that hold what a step printed which may tell. */
  telling: ReadonlyMap<string, Tells>;
  /** Texts of files that the command wrote itself. Another shell finds them too. */
  scripts: ReadonlyMap<string, string>;
}

/** What stands in both of them with the same value. */
const shared = <T>(a: ReadonlyMap<string, T>, b: ReadonlyMap<string, T>) =>
  a === b ? a : new Map([...a].filter(([name, value]) => b.get(name) === value));

/** What holds whichever of the two it is. Undefined: it cannot be that one. */
function meet(a: Shell, b: Shell | undefined): Shell;
function meet(a: Shell | undefined, b: Shell | undefined): Shell | undefined;
function meet(a: Shell | undefined, b: Shell | undefined): Shell | undefined {
  if (!a || !b || a === b) return a ?? b;
  return {
    here: a.here === b.here ? a.here : null,
    back: a.back === b.back ? a.back : null,
    stops: a.stops && b.stops,
    pipefail: a.pipefail && b.pipefail,
    functions: new Map([...a.functions, ...b.functions]),
    known: shared(a.known, b.known),
    telling: new Map([...a.telling, ...b.telling]),
    scripts: shared(a.scripts, b.scripts),
  };
}

/** What holds for all of a part of the command. */
interface Around extends Streams {
  isInLoop: boolean;
  /** It goes on beside the steps that follow. */
  isBeside: boolean;
  /** `&&`, `||`, `if` or `!` wait for its end, so `set -e` does nothing. */
  isWaited: boolean;
  calls: number;
  /** The step stands in a text that a shell reads, so `fates` cannot know it. */
  isInText: boolean;
  /** The place of the step that runs a text which stands otherwise in the command. */
  place: number | undefined;
  /** The shell that runs it, where the command names one of the two that differ here. */
  reader: 'zsh' | 'bash' | undefined;
  /** With `pipefail`: what stands behind it in a pipe may stop reading, which ends it without a word. */
  mayBeStopped: boolean;
}

const NOTHING: Script = { items: [] };

class Planner {
  readonly checks: PlannedCheck[] = [];
  readonly works: Work[] = [];
  readonly handed: number[] = [];
  readonly asked: number[] = [];
  readonly moments: Moment[] = [];
  scripts = 0;
  isDamaged = false;
  /** A trap may end the shell with a number of its own. */
  isTrapped = false;
  /** Another shell reads a text in it, so a complaint about the syntax may be about that one. */
  hasTexts = false;

  private readonly command: string;
  /** How often `mktemp` ran, and once more for `$TMPDIR`: what they name is read as one name. */
  private temporaries: number;
  private readonly fates: ReadonlyMap<Node, Fate>;
  private readonly changes: Changes;
  private readonly where: WhereShown;
  private shell: Shell;
  private around: Around = {
    words: RECORD,
    errors: RECORD,
    isInLoop: false,
    isBeside: false,
    isWaited: false,
    calls: 0,
    isInText: false,
    place: undefined,
    reader: undefined,
    mayBeStopped: false,
  };
  /** Steps of which the record shows that the shell came to them. */
  private readonly reached: ReadonlySet<Node>;
  /** How many of them were planned. */
  private seen = 0;
  private steps = 0;
  private ids = 0;
  /** What ran last, for the status of each part of a pipe. */
  private before: Plan | undefined;
  /** Steps that may print a result that is none of a check, and where they print it. */
  private readonly tellers: Array<{ step: Step; tells: Tells; by: string; words: Stream }> = [];
  /** What the steps in a `$( )` may tell. */
  private innerTells: Tells | undefined;
  /** Programs with a complaint. A step in a text may have made it too. */
  readonly complaining = new Set<string>();
  /** The lines of the scripts that ran. Undefined: one may have run unseen. */
  private headers: string[] | undefined = [];
  constructor(
    command: string,
    tree: Script,
    from: string | undefined,
    fates: ReadonlyMap<Node, Fate>,
    reached: ReadonlySet<Node>,
  ) {
    this.command = command;
    this.temporaries = command.includes('TMPDIR') ? 1 : 0;
    this.fates = fates;
    this.reached = reached;
    this.changes = new Changes(from);
    this.where = new WhereShown(command, tree);
    this.shell = this.fresh(from, new Map());
  }

  /** Plans the whole command. */
  all(tree: Script): Plan {
    const plan = this.script(tree);
    const { reports } = this.where;
    // What went into a file or a variable is told by the step that shows it. But where a check
    // prints there too, nobody can tell the two apart.
    for (const { step, tells, by, words } of this.tellers) {
      const { through, into } = words;
      if (into.length === 0 || into.some(({ name }) => reports.has(name)))
        Object.assign(step, { tells, by, ...(through.length > 0 ? { through } : {}) });
    }
    return plan;
  }

  /** A shell in which nothing ran yet. */
  private fresh(here: Shell['here'], scripts: Shell['scripts']): Shell {
    return {
      here,
      back: null,
      stops: false,
      pipefail: false,
      functions: new Map(),
      known: new Map([
        ['HOME', { text: '~' }],
        ['TMPDIR', { text: TEMPORARY }],
      ]),
      telling: new Map(),
      scripts,
    };
  }

  /** Plans a part with other things around it. */
  private within<T>(changed: Partial<Around>, plan: () => T): T {
    const { around } = this;
    this.around = { ...around, ...changed };
    const planned = plan();
    this.around = around;
    return planned;
  }

  /** Plans the steps of a function, or a text that a shell reads. */
  private called(changed: Partial<Around>, plan: () => Plan): Plan {
    const calls = this.around.calls + 1;
    if (calls <= MAX_CALLS) return this.within({ ...changed, calls }, plan);
    this.isDamaged = true;
    return { is: 'step', ends: 'any' };
  }

  /** Plans what runs in a shell of its own. The files that it writes are those of all. */
  private apart<T>(plan: () => T): T {
    const { shell } = this;
    const planned = plan();
    this.shell = { ...shell, scripts: this.shell.scripts };
    return planned;
  }

  /** The steps of a script, one behind the other. */
  private script({ items }: Script): Plan {
    const out: PlanItem[] = [];
    /** What holds in a chain of `&&` and `||` where it went well so far, and where it did not. */
    let good: Shell | undefined;
    let bad: Shell | undefined;
    let reached: Joint = '';
    for (const { node, joint } of items) {
      if (this.isTooLong()) break;
      const start = reached === '&&' ? good : reached === '||' ? bad : this.shell;
      const before = start ?? this.shell;
      this.shell = before;
      const isWaited = joint === '&&' || joint === '||';
      const { seen } = this;
      const plan =
        joint === '&'
          ? this.within({ isBeside: true }, () => this.apart(() => this.node(node)))
          : this.within(isWaited ? { isWaited } : {}, () => this.node(node));
      // Nobody knows when it writes.
      if (joint === '&') this.shell = meet(before, this.shell);
      // What only runs where a step failed that would have said so did not run.
      const ends = start ? this.endsOf(plan, before) : {};
      good = reached === '||' ? meet(good, ends.good) : ends.good;
      bad = reached === '&&' ? meet(bad, ends.bad) : ends.bad;
      if (!isWaited) this.shell = meet(good, bad) ?? this.shell;
      if (this.seen > seen) noteWay(out);
      // `exec 2> errors.log` holds for all that comes behind it in this shell.
      const [word, another] = node.words;
      if (node.kind === 'step' && word?.text === 'exec' && !another)
        this.around = { ...this.around, ...this.where.of(node, this.around) };
      const stops = this.shell.stops && !this.around.isWaited && !isWaited && mayStop(node, joint);
      out.push({ plan, joint, ...(stops ? { stops } : {}) });
      this.before = plan;
      reached = joint;
    }
    const [only] = out;
    return out.length === 1 && only && !only.stops && only.joint !== '&'
      ? only.plan
      : { is: 'list', items: out };
  }

  private isTooLong(): boolean {
    if (this.steps < MAX_STEPS) return false;
    this.isDamaged = true;
    return true;
  }

  /** What a step leaves where it ended well, and where it failed. Without one it cannot have. */
  private endsOf(plan: Plan, before: Shell): { good?: Shell | undefined; bad?: Shell | undefined } {
    const { shell } = this;
    if (leaves(plan)) return {};
    if (plan.is === 'not') {
      const { good, bad } = this.endsOf(plan.body, before);
      return { good: bad, bad: good };
    }
    if (plan.is !== 'step') return { good: shell, bad: shell };
    // A `cd` that failed left the folder as it was.
    const bad = { bad: { ...meet(before, shell), here: before.here, back: before.back } };
    if (plan.ends === 'bad') return bad;
    const saysSo = plan.ends === 'ok' || plan.loud !== undefined;
    return { good: shell, ...(saysSo ? {} : bad) };
  }

  private node(node: Node): Plan {
    this.steps += 1;
    if (this.reached.has(node) && !this.isRepeated()) this.seen += 1;
    const plan = () => this.within(this.where.of(node, this.around), () => this.planned(node));
    const fate = this.fates.get(node);
    if (fate !== 'never' && fate !== 'ends') return plan();
    const givenUp: Plan =
      fate === 'never'
        ? { is: 'step', ends: node.not ? 'ok' : 'bad' }
        : // Out of a function zsh takes along the status of what ran before it.
          { is: 'leave', how: 'exit', code: this.around.calls > 0 ? 'any' : 'bad' };
    // Of several rounds, or of several calls, it was one.
    if (this.isRepeated()) return { is: 'case', arms: [plan(), givenUp], all: true };
    // Its checks stand in the plan, but no step is one of them.
    const { length } = this.works;
    const { length: moments } = this.moments;
    const { shell } = this;
    this.where.aside(plan);
    this.shell = shell;
    this.works.length = length;
    this.moments.length = moments;
    return givenUp;
  }

  private planned(node: Node): Plan {
    const { here } = this.shell;
    const isStep = node.kind === 'step';
    const values = isStep ? [] : this.valuesOf(node);
    let plan = node.not ? this.within({ isWaited: true }, () => this.kind(node)) : this.kind(node);
    if (!isStep && node.outputs.length > 0) plan = this.noteWork(plan, node, here);
    return inRow([...values, node.not ? { is: 'not', body: plan } : plan]);
  }

  private isRepeated = () => this.around.isInLoop || this.around.calls > 0;

  private kind(node: Node): Plan {
    const [first = NOTHING, second = NOTHING] = node.parts;
    switch (node.kind) {
      case 'step':
        return this.step(node);
      case 'pipe':
        return this.pipe(node);
      case 'group':
        return this.script(first);
      case 'shell':
        return { is: 'shell', body: this.apart(() => this.script(first)) };
      case 'if':
        return this.choice(node);
      case 'while':
      case 'until':
        return this.loop(node, second, first);
      case 'for':
        return this.loop(node, first);
      case 'case':
        return this.arms(node);
      case 'function': {
        const [name = ''] = node.words.map(textOf);
        this.shell = { ...this.shell, functions: noted(this.shell.functions, name, first) };
        return { is: 'step', ends: 'ok' };
      }
    }
  }

  /** A test sees what the tests before it did, and a body also what its own test did. */
  private choice({ parts }: Node): Plan {
    const arms: Array<{ test: Plan; body: Plan }> = [];
    const ends: Shell[] = [];
    let at = 0;
    for (; at + 1 < parts.length; at += 2) {
      const [test = NOTHING, body = NOTHING] = parts.slice(at);
      const { seen } = this;
      const asked = this.within({ isWaited: true }, () => this.script(test));
      const { shell, seen: seenHere } = this;
      const taken = this.script(body);
      if (this.seen > seenHere) asked.went = 'ok';
      if (this.seen > seen) for (const before of arms) before.test.went = 'bad';
      arms.push({ test: asked, body: taken });
      ends.push(this.shell);
      this.shell = shell;
    }
    const last = parts[at];
    const { seen } = this;
    const other = last && this.script(last);
    if (this.seen > seen) for (const { test } of arms) test.went = 'bad';
    this.shell = ends.reduce((a, b) => meet(a, b), this.shell);
    return { is: 'if', arms, ...(other ? { other } : {}) };
  }

  private arms({ words, parts }: Node): Plan {
    const { shell } = this;
    const ends: Shell[] = [];
    const arms = parts.map((part) => {
      this.shell = shell;
      const plan = this.script(part);
      ends.push(this.shell);
      return plan;
    });
    this.shell = ends.reduce((a, b) => meet(a, b), shell);
    const isAll = words.slice(1).some((word) => textOf(word) === '*');
    return { is: 'case', arms, ...(isAll ? { all: true } : {}) };
  }

  private loop(node: Node, inner: Script, asked?: Script): Plan {
    if (node.kind === 'for') this.changes.each(node.words);
    // What a round gives a new value to, the next one finds changed.
    const known = new Map(this.shell.known);
    for (const name of namesSetIn(node)) known.delete(name);
    const start = { ...this.shell, known };
    this.shell = start;
    const from = this.checks.length;
    const [test, body] = this.within({ isInLoop: true }, () => [
      asked && this.within({ isWaited: true }, () => this.script(asked)),
      this.script(inner),
    ]);
    const rounds = asked ? 0 : roundsOf(node.words.slice(2));
    for (const check of this.checks.slice(from)) check.rounds = rounds * (check.rounds ?? 1);
    // The next round runs another text than the first one.
    if (shared(start.scripts, this.shell.scripts).size < start.scripts.size) this.isDamaged = true;
    // The second round begins where the first one ended.
    if (this.shell.here !== start.here)
      for (const check of this.checks.slice(from)) check.folder = null;
    this.shell = meet(start, this.shell);
    const isOnce = !asked && node.words.slice(2).some(({ text }) => isToldWhole(text));
    return {
      is: 'loop',
      ...(test ? { test } : {}),
      ...(node.kind === 'until' ? { until: true } : {}),
      body,
      ...(isOnce ? { once: true } : {}),
    };
  }

  private pipe({ parts }: Node): Plan {
    const nodes = parts.flatMap(({ items }) => items.map(({ node }) => node));
    const last = nodes.at(-1);
    const { words: end } = last ? this.where.of(last, this.around) : this.around;
    const streams = this.where.ofPipe(nodes, end);
    const { shell } = this;
    const { length: from } = this.moments;
    const plans: Plan[] = [];
    for (const [index, part] of nodes.entries()) {
      if (this.isTooLong()) break;
      const plan = () => this.node(part);
      const words = streams[index] ?? end;
      const mayBeStopped =
        this.around.mayBeStopped ||
        (shell.pipefail && !nodes.slice(index + 1).every(readsToTheEnd));
      plans.push(
        part === last ? plan() : this.within({ words, mayBeStopped }, () => this.apart(plan)),
      );
    }
    const inside = this.moments.slice(from);
    if (inside.length > 1)
      for (const moment of inside) if (moment.work !== undefined) moment.loose = true;
    // Zsh runs the last part itself, and bash in a shell of its own.
    this.shell = { ...meet(shell, this.shell), scripts: this.shell.scripts };
    return { is: 'pipe', parts: plans, ...(shell.pipefail ? { anyFails: true } : {}) };
  }

  private step(node: Node): Plan {
    const { here } = this.shell;
    const before = this.innerTells;
    this.innerTells = undefined;
    const from = node.words.findIndex(({ text }) => !ASSIGNMENT.test(text));
    const words = from < 0 ? [] : node.words.slice(from);
    for (const { text } of node.words) this.where.renew(ASSIGNMENT.exec(text)?.[1]);
    const isSetting = words.length === 0 && node.words.length > 0;
    const inner = this.valuesOf(node, isSetting ? node.words : []);
    const isCall = this.shell.functions.has(plain(words[0]?.text ?? ''));
    const step: Step = { is: 'step', ends: 'ok' };
    if (isSetting) this.assign(step, node.words);
    const plan = this.noteWork(
      isSetting ? step : this.run(node, words),
      // The steps of a function are planned on their own.
      isCall ? { ...node, words: [], documents: [] } : node,
      here,
    );
    this.innerTells = both(before, this.innerTells);
    // `x=$(npm test)` ends as its value does.
    if (isSetting && inner.length > 0) return inRow(inner);
    // What `exec` starts stands in the place of the shell, so nothing runs behind it.
    const isLast = words.length > 1 && plain(words[0]?.text ?? '') === 'exec';
    return inRow([
      ...inner,
      plan,
      ...(isLast ? [{ is: 'leave', how: 'exit', code: 'last' } as const] : []),
    ]);
  }

  /**
   * What runs in the `$( )` of a step or a block, before it. What that prints is a value and not yet
   * shown. `sets`: the words of a step that only gives values to names.
   */
  private valuesOf({ inside }: Node, sets: readonly Word[] = []): Plan[] {
    const { before } = this;
    const [, target, isMore] = ASSIGNMENT.exec(sets[0]?.text ?? '') ?? [];
    const isOnly = sets.length === 1 && inside.length === 1 && !isMore;
    const name = isOnly ? target : undefined;
    const plans = inside.map(
      (script): Plan => ({
        is: 'shell',
        body: this.within({ words: this.where.ofValue(script, name) }, () =>
          this.apart(() => {
            // Bash does not take `set -e` along into it.
            this.shell = { ...this.shell, stops: false };
            return this.script(script);
          }),
        ),
      }),
    );
    this.before = before;
    return plans;
  }

  /** `name=value`: what the name stands for from here on. */
  private assign(step: Step, words: readonly Word[]): void {
    for (const { text } of words) {
      const [all = '', name = '', isMore] = ASSIGNMENT.exec(text) ?? [];
      if (!name) continue;
      const value = isMore ? LOST : text.slice(all.length);
      const own = this.valueOf(value);
      let stands: Value | undefined = own === undefined ? undefined : { text: own };
      const status = this.status(value);
      if (status === 'last') {
        step.keeps = status;
        stands = { kept: this.idOf(step) };
      } else if (status) stands = status;
      const tells = value.includes(LOST) ? this.innerTells : undefined;
      const { known, telling } = this.shell;
      this.shell = {
        ...this.shell,
        known: noted(known, name, stands),
        telling: tells || !isMore ? noted(telling, name, tells) : telling,
      };
    }
  }

  /** What a word stands for. Undefined: the command does not say it for sure. */
  private valueOf(text: string): string | undefined {
    let isKnown = !text.includes(LOST) && text.length <= MAX_VALUE;
    const value = text.replace(A_VARIABLE, (_, name: string) => {
      const own = name === 'PWD' ? { text: this.shell.here } : this.shell.known.get(name);
      if (own && 'text' in own && typeof own.text === 'string') return own.text;
      isKnown = false;
      return '';
    });
    return isKnown && value.length <= MAX_VALUE ? value : undefined;
  }

  /** A step that is more than an assignment. `words`: without the variables that are set for it. */
  private run(node: Node, words: readonly Word[]): Plan {
    const texts = words.map(({ text }) => text);
    const [program = '', next = ''] = texts.map(plain);
    const isRepeated = this.isRepeated();
    const isDoubted = this.around.isInText && this.complaining.has(program);
    const fate = this.fates.get(node) ?? (isDoubted ? 'perhaps' : undefined);
    const hasFailed = fate === 'failed';
    const body = this.shell.functions.get(program);
    if (body) {
      const plan = this.called({}, () => this.script(body));
      // Behind it such a name stands again for what it stood for before.
      for (const name of localIn(body)) {
        const known = noted(this.shell.known, name, undefined);
        this.shell = { ...this.shell, known };
      }
      return { is: 'call', body: plan };
    }
    switch (program) {
      case '':
      case ':':
      case 'true':
        return { is: 'step', ends: 'ok' };
      case 'false':
        return { is: 'step', ends: 'bad' };
      case 'break':
      case 'continue':
        return { is: 'leave', how: program, code: 'ok' };
      case 'exit':
        // Bash ends with a number of its own where it cannot read this one, as in `$pipestatus[1]`.
        return hasFailed && !isRepeated
          ? { is: 'leave', how: program, code: 'bad' }
          : this.leave(program, texts[1]);
      case 'return': {
        // Bash says that it cannot return from here, and goes on.
        const line = '.*: return: can only .*';
        return hasFailed && !isRepeated
          ? { is: 'step', ends: 'bad', says: { line, shown: 'all' } }
          : this.leave(program, texts[1]);
      }
      case 'set':
        this.set(texts.slice(1).map(plain));
        return { is: 'step', ends: 'ok' };
      case 'read':
        // The lines of a file, or of what stands before it in a pipe.
        for (const name of texts.slice(1).map(plain)) {
          const known = noted(this.shell.known, name, undefined);
          this.shell = { ...this.shell, known, telling: noted(this.shell.telling, name, 'text') };
        }
        return { is: 'step', ends: 'any' };
      case 'trap': {
        if (/^-|^$/.test(next)) return { is: 'step', ends: 'ok' };
        this.isTrapped ||= /\b(?:exit|return)\b/.test(next);
        const plan = this.within({ isBeside: true }, () =>
          this.apart(() => this.text(texts[1] ?? '', node)),
        );
        return {
          is: 'list',
          items: [
            { plan, joint: '&' },
            { plan: { is: 'step', ends: 'ok' }, joint: '' },
          ],
        };
      }
      case '[':
      case '[[':
      case 'test': {
        const step: Step = { is: 'step', ends: hasFailed && !isRepeated ? 'bad' : 'any' };
        const asks = hasFailed ? undefined : this.asksFor(texts);
        if (!asks) return step;
        const { status } = asks;
        if (!isUnsure(status)) {
          if (typeof status === 'object' && !this.around.isInLoop)
            this.asked.push('of' in status ? status.of : status.kept);
          return { ...step, asks };
        }
        // Where the name is not known, `[ -eq 0 ]` is an error. In quotes it is compared as 0.
        const isError = program !== '[[' && !/^["']/.test(words[1]?.raw ?? '');
        return isError
          ? {
              is: 'case',
              arms: [
                { ...step, asks },
                { is: 'step', ends: 'bad' },
              ],
              all: true,
            }
          : step;
      }
      case 'builtin':
      case 'command': {
        if (!/^(?:cd|pushd|popd)$/.test(next)) break;
        const { shell } = this;
        const plan = this.run(node, words.slice(1));
        // With `command` zsh starts a program that is called so, and stays where it is.
        const isUnknown = program === 'command' && this.around.reader !== 'bash';
        if (isUnknown) this.shell = { ...shell, here: null };
        return plan;
      }
      case 'cd':
      case 'pushd':
      case 'popd':
        if (!hasFailed) this.move(program, texts.slice(1));
        else if (isRepeated) this.shell = { ...this.shell, here: null };
        break;
      case 'wait':
        if (words.length === 1) return { is: 'step', ends: 'ok', waits: true };
        break;
    }
    const started = startedBy(node.words) ?? { program, args: [], folders: [], settings: [] };
    const text = this.textRunBy(started, node, texts);
    if (text) return text;
    const check = checkOf(node.words, this.shell.here);
    if (check) return this.check(node, check);
    /** Nothing before it can have run make as well. */
    const isFirst = this.headers?.length === 0;
    const step = this.other(node, started, texts);
    if (SETS_NAMES.test(program)) this.assign(step, words.slice(1));
    if (fate) delete step.loud;
    // Of several rounds, or of several calls, one failed.
    if (hasFailed && !isRepeated) {
      step.ends = 'bad';
      const targets = /^g?make$/.test(nameIn(program)) ? texts.slice(1).filter(isTarget) : [];
      // This line shows that it did begin, so what stands before its `&&` ended well. It may be
      // missing, because make can name a target behind this one.
      if (isFirst && targets.length > 0)
        step.says = { line: brokenIn(targets.map(plain)), shown: 'cut' };
    }
    return step;
  }

  private check(node: Node, found: Omit<PlannedCheck, 'place' | 'shown'>): Step {
    const { isInLoop, place = node.place } = this.around;
    const again = isInLoop ? { again: true as const } : {};
    const last = node.words.at(-1);
    // A text that stands otherwise in the command has no words there.
    const end = last && this.around.place === undefined ? last.place + last.raw.length : undefined;
    // Nor has a round of a loop: what is typed there names no check.
    const to = node.round && end !== undefined ? place : end;
    const check: PlannedCheck = {
      ...found,
      place,
      ...(to === undefined ? {} : { to }),
      shown: 'all',
      ...again,
    };
    this.where.note(check, node.words, this.around);
    this.checks.push(check);
    const step: Step = { is: 'step', ends: 'any', check: this.checks.length - 1 };
    this.moments.push({ check: this.checks.length - 1, ...this.isLoose() });
    this.noteScript(step, node, !isDirect(check));
    return step;
  }

  /** A step that checks nothing. */
  private other(node: Node, started: Started, texts: readonly string[]): Step {
    const { words, errors, mayBeStopped } = this.around;
    const { program, args } = started;
    const name = nameIn(program);
    if (RUNS_SCRIPTS.test(name)) this.scripts += 1;
    if (name === 'mktemp') this.temporaries += 1;
    // `export $(cat .env)` fails where the file holds a word that is no name.
    const isGiven = SETS_NAMES.test(name) && args.some(({ text }) => text.startsWith(LOST));
    const step: Step = { is: 'step', ends: ENDS_WELL.test(name) && !isGiven ? 'ok' : 'any' };
    const isHeard = errors.shown === 'all' && !mayBeStopped;
    if (step.ends === 'any' && isHeard && complains(name, args.map(textOf))) step.loud = name;
    let mayStart = false;
    if (words.shown !== 'none') {
      const says = this.says(node, texts);
      if (says) step.says = says;
      const shows = this.where.show(node, { ...started, program: name }, this.around);
      if (shows.length > 0) step.shows = shows.map((check) => this.checks.indexOf(check));
      const document = node.documents[0]?.text ?? '';
      const script = this.written.textRunBy(name, args, document, this.shell.here);
      const { reports } = this.where;
      const tells = mayTell(started, node, { reports, telling: this.shell.telling, script });
      if (tells) this.tellers.push({ step, tells, by: name.slice(0, MAX_NAME), words });
      if (hasOwnWords(started)) step.hasOwnWords = 'always';
      else if (installs(started)) step.hasOwnWords = 'without scripts';
      this.innerTells = both(this.innerTells, tells);
      mayStart = tells === 'program' || (tells !== undefined && script !== undefined);
    }
    this.noteScript(step, node, mayStart);
    return step;
  }

  /** The plan of a script of the shell that a step runs, where the command holds its text. */
  private textRunBy(
    { program, args }: Started,
    node: Node,
    texts: readonly string[],
  ): Plan | undefined {
    if (texts[0] === 'eval') {
      const text = texts.slice(1).join(' ');
      return isOnlyValues(text) ? undefined : this.text(text, node);
    }
    const { here } = this.shell;
    const name = nameIn(program);
    if (!SHELL.test(name)) {
      const own = this.written.scriptIn({ text: program, raw: program, place: 0 }, here);
      if (own === undefined || !isOfShell(own)) return undefined;
      const [, shell = '', options = ''] = FIRST_LINE.exec(own) ?? [];
      return this.text(own, node, { shell: nameIn(shell), options: options.split(/\s+/) });
    }
    const { options, rest } = toldToShell(args);
    const [file] = rest;
    const [document] = node.documents;
    const text = options.some((word) => /^-[a-z]*c[a-z]*$/.test(word))
      ? file?.text
      : file
        ? this.written.scriptIn(file, here)
        : // Another shell put the values into it before this one reads it.
          document?.isFilled && document.text.includes('$')
          ? document.text + LOST
          : document?.text;
    return text === undefined || isOnlyValues(text)
      ? undefined
      : this.text(text, node, { shell: name, options });
  }

  /** What a shell reads that stands in the command as a text. `own`: it is one of its own. */
  private text(
    text: string,
    node: Node,
    own?: { shell: string; options: readonly string[] },
  ): Plan {
    this.hasTexts = true;
    const whole = plain(text).replaceAll(LOST, '');
    const from = this.command.indexOf(whole, node.place);
    const at = from < 0 ? this.command.indexOf(whole) : from;
    const read = readShell(whole, Math.max(at, 0));
    this.isDamaged ||= read.damaged || !isToldWhole(text);
    const place = at < 0 ? (this.around.place ?? node.place) : undefined;
    return this.called({ place, isInText: true }, () => {
      if (!own) return this.script(read);
      const { shell, options } = own;
      const reader = shell === 'zsh' || shell === 'bash' ? shell : undefined;
      const body = this.apart(() => {
        this.shell = this.fresh(this.shell.here, this.shell.scripts);
        this.set(options);
        return this.within({ isWaited: false, reader }, () => this.script(read));
      });
      return { is: 'shell', body, own: true };
    });
  }

  /** What the steps change, with the files as they stand here. */
  private get written(): Changes {
    this.changes.scripts = this.shell.scripts;
    return this.changes;
  }

  /** Notes what a step changes, or the file into which all of a block prints. */
  private noteWork(plan: Plan, node: Node, here = this.shell.here): Plan {
    const { files, unread, touches, complains } = this.written.of(node, here);
    this.shell = { ...this.shell, scripts: this.changes.scripts };
    const git = plan.is === 'step' ? gitWorkOf(node) : undefined;
    if (!touches && !git) return plan;
    const isLate = plan.is === 'step' && plan.check !== undefined && node.outputs.length > 0;
    this.works.push({
      ...{ files, unread },
      ...(touches ? { touches: this.surely(touches, node) } : {}),
      ...(complains ? { complains } : {}),
      ...(git ? { git } : {}),
      ...(isLate ? { late: true } : {}),
    });
    const work = this.works.length - 1;
    // All of a block prints into its file while it runs.
    this.moments.push({
      work,
      ...(plan.is === 'step' ? this.isLoose() : { loose: true, beside: true }),
      ...(plan.is === 'step' && plan.check !== undefined ? { of: plan.check } : {}),
      ...(this.around.errors.shown === 'all' ? {} : { mute: true }),
    });
    // What the only step of a block changes is a work of its own.
    if (plan.work !== undefined) return { is: 'list', items: [{ plan, joint: '' }], work };
    plan.work = work;
    return plan;
  }

  private isLoose(): Pick<Moment, 'loose' | 'beside'> {
    if (this.around.isBeside) return { loose: true, beside: true };
    return this.around.isInLoop ? { loose: true } : {};
  }

  /** What a step touches, as far as its words name one file whatever ran before it. */
  private surely(touches: Touch[], { words, outputs }: Node): Touch[] {
    // `[ -n "$CI" ] && F=b.ts; cp $F /tmp/a`
    const isOpen = ({ text }: { text: string }) =>
      text.includes(VAR) && this.valueOf(text) !== this.changes.textOf(text);
    if (words.some(isOpen) || outputs.some(isOpen)) return [{}];
    if (this.temporaries < 2) return touches;
    return touches.map(({ from, ...touch }) =>
      from === undefined || `${from} ${touch.path}`.includes(TEMPORARY)
        ? touch
        : { ...touch, from },
    );
  }

  /**
   * Notes the header of a script, `> shop@1.0.0 test`: npm and pnpm print it before they run one.
   * `mayStart`: this step may run scripts that the command does not name.
   */
  private noteScript(step: Step, node: Node, mayStart: boolean): void {
    const { words, isInLoop, isBeside } = this.around;
    const name = scriptOf(node, step.check !== undefined);
    if (name !== undefined && words.shown === 'all' && !isInLoop && !isBeside) {
      // Its own `pretest` runs before `test`. Without a name in package.json there is none in the line.
      const line = `> (?:\\S*@[^\\s@]* )?(?:pre)?${literally(name)}(?: /.*)?`;
      step.begins = { line, ...(this.headers ? { behind: this.headers } : {}) };
      if (this.headers && !this.headers.includes(line))
        this.headers = this.headers.length < MAX_SCRIPTS ? [...this.headers, line] : undefined;
    } else if (mayStart) this.headers = undefined;
  }

  private idOf(plan: Plan): number {
    this.ids += plan.id === undefined ? 1 : 0;
    plan.id ??= this.ids;
    return plan.id;
  }

  /** The status that a word stands for: `$?`, `${PIPESTATUS[0]}`, `$code`. */
  private status(text: string): Status | undefined {
    if (!text.startsWith(VAR) || text.indexOf(END) !== text.length - 1) return undefined;
    const name = text.slice(1, -1);
    if (name === '?') return 'last';
    const [, how, digit] = /^(pipestatus|PIPESTATUS) (\d)$/.exec(name) ?? [];
    if (!how) {
      const value = this.shell.known.get(name);
      return value && !('text' in value) ? value : undefined;
    }
    const { before } = this;
    const { reader } = this.around;
    const plan =
      before?.is === 'pipe' ? before.parts[Number(digit) - 1] : digit === '1' ? before : undefined;
    if (!plan || (reader && (reader === 'bash') !== (how === 'PIPESTATUS'))) return undefined;
    return { of: this.idOf(plan), ...(reader ? {} : { mayBeEmpty: true }) };
  }

  private leave(how: 'exit' | 'return', text: string | undefined): Plan {
    if (text === undefined) return { is: 'leave', how, code: 'last' };
    if (/^\d+$/.test(text)) {
      const number = Number(text) % 256;
      return { is: 'leave', how, code: number === 0 ? 'ok' : 'bad', number };
    }
    const code = this.status(text) ?? 'any';
    if (typeof code === 'string') return { is: 'leave', how, code };
    // In a loop each round has a status of its own.
    if (this.around.isInLoop) return { is: 'leave', how, code: 'any' };
    this.handed.push('of' in code ? code.of : code.kept);
    if (!isUnsure(code)) return { is: 'leave', how, code };
    // Without a number it ends with what ran last, and with nothing in quotes well.
    const ways = [code, 'last', 'ok'] as const;
    return { is: 'case', arms: ways.map((way) => ({ is: 'leave', how, code: way })), all: true };
  }

  private asksFor([, status = '', sign = '', number, end = '']: readonly string[]): Step['asks'] {
    const found = number === '0' && /^\]{0,2}$/.test(end) ? this.status(status) : undefined;
    const zero = /^(?:-eq|==?)$/.test(sign);
    return found && (zero || /^(?:-ne|!=|-gt)$/.test(sign)) ? { status: found, zero } : undefined;
  }

  private set(words: readonly string[]): void {
    let { stops, pipefail } = this.shell;
    for (const [index, word] of words.entries()) {
      if (!/^[-+][a-z]+$/.test(word)) continue;
      const isOn = word.startsWith('-');
      const name = word.endsWith('o') ? words[index + 1] : '';
      if (word.includes('e') || name === 'errexit') stops = isOn;
      if (name === 'pipefail') pipefail = isOn;
    }
    this.shell = { ...this.shell, stops, pipefail };
  }

  private move(program: string, texts: readonly string[]): void {
    const { here, back } = this.shell;
    const target = texts.find((text) => !/^-./.test(text)) ?? (program === 'cd' ? '~' : LOST);
    const path = program === 'popd' ? undefined : this.valueOf(target);
    const folder =
      target === '-' ? back : path === undefined ? null : resolveFolder(here, plain(path));
    this.shell = { ...this.shell, here: folder, back: here };
  }

  /** What `echo` prints, when that is one line. */
  private says({ inside }: Node, [program, ...texts]: readonly string[]): Step['says'] {
    const text = lineOf(program ?? '', texts);
    if (text === undefined || text.trim() === '' || text.length > MAX_VALUE) return undefined;
    // The shell makes other words of `{a,b}`, and `echo` another letter of `\t`.
    if (/[\\\n]/.test(text) || text.includes(OPEN) || IS_HIDDEN.test(text)) return undefined;
    const { words, isBeside } = this.around;
    let status: Status | undefined;
    let isMany = false;
    let hasLetters = false;
    const pieces = text.split(PIECES).filter(Boolean);
    const line = pieces.map((piece, index) => {
      if (piece === LOST || piece === STAR || piece === SET) return '.*?';
      if (!piece.startsWith(VAR)) {
        hasLetters ||= piece.trim() !== '';
        return literally(plain(piece));
      }
      let found = this.status(piece);
      // What runs in `$( )` has a status too, which `$?` behind it stands for.
      if (found === 'last' && inside.length > 0)
        found = index <= 1 && this.before ? { of: this.idOf(this.before) } : undefined;
      if (!found) return '.*?';
      isMany ||= status !== undefined;
      status = found;
      return '(\\d*)';
    });
    // Any line could be one that holds nothing but values.
    const isNumber = pieces.length === 1 && status !== undefined;
    if (isMany || !(hasLetters || isNumber)) return undefined;
    return {
      line: isNumber ? '(\\d+)' : line.join(''),
      ...(status ? { status } : {}),
      // In bash `printf` takes a dash for an option and prints nothing. A status with another name
      // leaves an empty line.
      shown:
        (program === 'printf' && texts[0]?.startsWith('-')) || (isNumber && isUnsure(status))
          ? least(words.shown, 'cut')
          : words.shown,
      ...(isBeside ? { behind: true } : {}),
    };
  }
}

const A_VARIABLE = new RegExp(`${VAR}([^${END}]*)${END}`, 'g');
const PIECES = new RegExp(`(${VAR}[^${END}]*${END}|[${LOST}${STAR}${SET}])`);

/** Whether a word of `make` is one of its targets, and no option or value. */
const isTarget = (text: string) => /^[\w./-]+$/.test(text) && !text.startsWith('-');
/** What make says when one of these targets failed. */
const brokenIn = (targets: readonly string[]) =>
  `g?make: \\*\\*\\* \\[(?:[^\\]\\s]+: )?(?:${targets.map(literally).join('|')})\\] Error \\d+`;

/** Plans that run one behind the other. */
function inRow(plans: readonly Plan[]): Plan {
  const [only] = plans;
  if (plans.length === 1 && only) return only;
  const last = plans.length - 1;
  return { is: 'list', items: plans.map((plan, i) => ({ plan, joint: i < last ? ';' : '' })) };
}

/** What two of them may tell. In a text that was written before stands an old result, if any. */
const both = (one: Tells | undefined, other: Tells | undefined) =>
  (['record', 'text', 'program'] as const).find((tells) => tells === one || tells === other);

/** The names with one more, or without one. */
function noted<T>(names: ReadonlyMap<string, T>, name: string, value: T | undefined) {
  if (value === undefined && !names.has(name)) return names;
  const out = new Map(names);
  out.delete(name);
  if (value === undefined) return out;
  const [oldest] = out.size < MAX_NAMES ? [] : out.keys();
  if (oldest !== undefined) out.delete(oldest);
  return out.set(name, value);
}

/** `$(seq 5)` and `{1..5}`. */
const A_COUNT = /^(?:\$\(seq (?:1 )?(\d{1,4})\)|\{1\.\.(\d{1,4})\})$/;
/** How many rounds a `for` goes over these words. 0: they do not tell. */
function roundsOf(words: readonly Word[]): number {
  let rounds = 0;
  for (const { text, raw } of words) {
    const [, seq, last] = A_COUNT.exec(raw) ?? [];
    // Of `*.js` the folder tells how many there are.
    const more = isToldWhole(text) && plain(text) === text ? 1 : Number(seq ?? last ?? 0);
    if (more === 0) return 0;
    rounds += more;
  }
  return rounds;
}

/** The names that a function keeps for itself. */
function* localIn(body: Script): Generator<string> {
  for (const { words } of nodesOf(body))
    if (/^(?:local|declare|typeset)$/.test(words[0]?.text ?? ''))
      for (const { text } of words.slice(1)) yield text.replace(/\+?=[\s\S]*$/, '');
}

/** The names that a loop gives another value in each round. */
function* namesSetIn(loop: Node): Generator<string> {
  for (const { kind, words } of nodesOf({ items: [{ node: loop, joint: '' }] })) {
    if (kind === 'for' && words[0]) yield textOf(words[0]);
    for (const { text } of words) {
      const name = ASSIGNMENT.exec(text)?.[1];
      if (name) yield name;
    }
  }
}

/** Whether the shell may not know the name of a status. */
const isUnsure = (status: Status | undefined): boolean =>
  typeof status === 'object' && 'of' in status && status.mayBeEmpty === true;

/** The words of a shell: its options, and what stands behind them. */
function toldToShell(args: readonly Word[]): { options: string[]; rest: readonly Word[] } {
  let at = 0;
  while (/^[-+]./.test(args[at]?.raw ?? ''))
    // `-o pipefail` is one option.
    at += /^[-+][a-zA-Z]*[oO]$|^--(?:rcfile|init-file)$/.test(args[at]?.raw ?? '') ? 2 : 1;
  return { options: args.slice(0, at).map(textOf), rest: args.slice(at) };
}

/** Whether a part of a pipe surely reads all that comes, so that no other one is stopped by it. */
function readsToTheEnd({ words }: Node): boolean {
  const { program = '', args = [] } = startedBy(words) ?? {};
  return (
    /^(?:cat|tee|tail|sort|uniq|wc|cut|tr|[ef]?grep)$/.test(nameIn(program)) &&
    !args.some(({ raw }) => /^-[a-zA-Z]*[qmlL]|^--(?:quiet|silent|max-count|files-with)/.test(raw))
  );
}

/** The step behind these ran. So what stands before its `&&` ended well, and before its `||` badly. */
function noteWay(before: readonly PlanItem[]): void {
  const way = before.at(-1)?.joint;
  if (way !== '&&' && way !== '||') return;
  for (const { plan, joint } of before.toReversed()) {
    if (joint !== way) return;
    plan.went = way === '&&' ? 'ok' : 'bad';
  }
}

/** Whether nothing behind it runs. */
const leaves = (plan: Plan): boolean =>
  plan.is === 'leave' ||
  (plan.is === 'list' &&
    plan.items.some(({ plan: one, joint }, i) => {
      const reached = plan.items[i - 1]?.joint;
      return joint !== '&' && reached !== '&&' && reached !== '||' && leaves(one);
    }));

/** `set -e` does not look at what goes on behind the shell, at `!`, or at the end of a block. */
const mayStop = ({ not, kind }: Node, joint: Joint): boolean =>
  !not && joint !== '&' && /^(?:step|pipe|shell)$/.test(kind);

/** The script that a package manager runs, if it says so before it begins. */
function scriptOf({ words }: Node, isCheck: boolean): string | undefined {
  const { program = '', args = [] } = startedBy(words) ?? {};
  if (!/^p?npm$/.test(program)) return undefined;
  if (words.some(({ raw }) => /^(?:-s|--silent|--loglevel(?:=.*)?)$/.test(raw))) return undefined;
  const [first = '', second] = args.map(textOf);
  if (/^run(?:-script)?$/.test(first)) return second;
  // `pnpm lint` runs a script of that name.
  return first === 'test' || (program === 'pnpm' && isCheck) ? first : undefined;
}

/** The words of `echo` and `printf` as one line. Undefined: it is none, or another program. */
function lineOf(program: string, texts: readonly string[]): string | undefined {
  if (program === 'echo') return /^-\w+$/.test(texts[0] ?? '') ? undefined : texts.join(' ');
  if (program !== 'printf') return undefined;
  const [form = '', ...values] = texts;
  if (!form.endsWith('\\n')) return undefined;
  const parts = form.slice(0, -2).split(/(%[%sd])/);
  // At another sign of that kind it stops.
  if (parts.some((part) => part.includes('%') && !/^%[%sd]$/.test(part))) return undefined;
  if (parts.filter((part) => /^%[sd]$/.test(part)).length !== values.length) return undefined;
  return parts
    .map((part) => (part === '%%' ? '%' : /^%[sd]$/.test(part) ? (values.shift() ?? '') : part))
    .join('');
}
