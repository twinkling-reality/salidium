import type { CommandPlan, Leave, Plan, PlanItem, Status, Step } from './planCommand.ts';
import {
  ANYWHERE,
  all,
  BAD,
  backward,
  beforeLine,
  behindLines,
  both,
  common,
  either,
  type Fits,
  type Hider,
  loopsIn,
  NONE,
  NOWHERE,
  noSigns,
  OK,
  onward,
  overLine,
  type Places,
  readSigns,
  type Said,
  type Signs,
  some,
  stepsIn,
  type Trust,
  union,
} from './recordedLines.ts';

/*
 * Holds a command against its record, and says how each of its checks can have gone.
 *
 * THE RULE. A run is one way through the command: each step ends well or badly, and the shell goes
 * on as its words say. A run fits when its steps print the lines that were recorded, in this order,
 * and when it ends as recorded. A check passed when it passed in every run that fits. It failed when
 * it failed in every run that fits. In all other cases the record does not tell.
 *
 * THE WALK. There are too many runs to try them one by one. Two passes go over the plan instead.
 * The first one begins at the end and asks of each part: with which status, and from which places
 * between the recorded lines, can the rest still fit (`fitsFrom`)? The second one begins at the
 * beginning and asks: where can a run be behind this part that still fits (`comesTo`)? What the
 * second one meets at a check is noted: it can have ended well here, or badly, or was left out.
 *
 * THREE EXAMPLES.
 *
 * 1. `npm test || echo FAILED; git status --short` ended well, and FAILED is not in the output.
 *    `echo` would have printed a line that is not there, so nothing fits from where it begins. The
 *    way past `||` is open only to tests that ended well: they passed.
 *    With FAILED in the output there is place 0 before that line and place 1 behind it. The run ends
 *    at place 1, only `echo` leads there, and only a failure leads to `echo`: they failed.
 *
 * 2. `npm test; echo "exit $?"` ended well, and `exit 1` is in the output.
 *    `echo` prints the status that it finds. So from place 0 to place 1 it comes only when it finds
 *    one that is not 0: the tests failed, although the command ended well.
 *
 * 3. `npm test | tail -5` ended well.
 *    A pipe ends as its last part does. The rest fits however the tests ended, so both stay
 *    possible, and `why` says that a pipe is the reason. What the tests printed may still tell it.
 *    That is read in whoseResult.ts, and judgeCommand.ts then walks once more with what they said
 *    (`said`).
 *
 * TO CHANGE SOMETHING HERE, bring a recorded run: a command, what it printed and how it ended, from
 * a shell that ran it. The table in concludeChecks.test.ts is made of such runs. What a shell does
 * is often not what one expects of it.
 */

/** How a check can have gone. */
export interface Open {
  /** In some run that fits it passed. */
  pass: boolean;
  fail: boolean;
  /** In some run that fits it was left out. */
  skip: boolean;
  /** What keeps the exit code of the command from telling its result. */
  why?: Hider | undefined;
  /** The number with which it ended, if it failed. */
  code?: number | undefined;
  /** It runs again only until it passes. So its last run is its result, and it failed only if none passed. */
  untilPassed?: true;
  /** A script that ended well whatever became of its checks. With `fail` one of them may have failed. */
  isMasked?: true;
  /** Between which of the recorded lines it ran, or the step that shows what it printed. */
  at: Places;
  /** When its last run began, on the clock of the walk. */
  begins: number;
}

/** What the record says about the end of a command. */
export interface Ending {
  ends?: 'ok' | 'bad';
  code?: number;
  /** What it printed, line by line. */
  lines: readonly string[];
  /** Nothing of it is missing. */
  complete: boolean;
  /** The first line from which on nothing is missing, where only the middle was cut out. */
  whole?: number;
  /** `set -e` ends it. Claude Code starts zsh in a way that makes it do nothing. */
  strict?: boolean;
}

/** What became of a step that changes files. */
export interface OpenWork {
  pass: boolean;
  fail: boolean;
  skip: boolean;
  /** When it ended, on the clock of the walk. */
  ends: number;
  /** The last check, by its number, that may have begun before this ended. -1: none. */
  after: number;
}

export interface Conclusion {
  checks: Open[];
  works: OpenWork[];
  /**
   * Between which of the recorded lines a step printed that may print a result which is none of these
   * checks. One that never ran is not in here.
   */
  tellers: ReadonlyMap<Step, Places>;
  whoFailed: () => Failures;
  /** The numbers of the lines that steps of the command printed themselves. */
  own: readonly number[];
  trust: Trust;
}

export interface Failures {
  /** In every run that fits one of the checks failed. */
  someFailed: boolean;
  /** Something failed, and each of these checks alone would explain it. */
  suspects: readonly number[];
}

export const NOBODY: Failures = { someFailed: false, suspects: [] };

/** With more checks that may have failed, none of them is asked about alone. */
const MAX_SUSPECTS = 8;
/** With more statuses that a shell hands on or asks for, they stay open. */
const MAX_HANDED = 3;
/** A loop of more steps is not one that tries something again. */
const MAX_RETRY = 30;
/** With more checks that are tried until they pass, each of their runs counts. */
const MAX_RETRIED = 8;
/** How often each step may be asked, on average. Loops in loops in loops would need more. */
const ROUNDS = 40;

/**
 * How each check can have gone. Undefined: the record contradicts what was understood of the command,
 * so nothing follows from it.
 */
export function concludeChecks(
  plan: CommandPlan,
  ending: Ending,
  said: ReadonlyMap<number, Said> = new Map(),
  levels: readonly Trust[] = ['order', 'words', 'none'],
): Conclusion | undefined {
  if (plan.damaged || plan.lost) return undefined;
  const steps = [...stepsIn(plan.body)];
  const budget = { left: ROUNDS * (steps.length + 100) };
  for (const trust of levels) {
    const signs = readSigns(plan, steps, ending, trust, said);
    const found = follow(plan, ending, signs, budget);
    if (!found) continue;
    for (const index of untilPassed(plan, budget)) {
      const open = found.checks[index];
      if (!open) continue;
      open.untilPassed = true;
      const fits = (changed: Partial<Signs>) =>
        follow(plan, ending, { ...signs, ...changed }, budget) !== undefined;
      open.fail &&= fits({ ends: new Map(signs.ends).set(index, 'bad') });
      // No run comes past a step that prints a line which is not there.
      const own = steps.filter(({ check }) => check === index).map((step) => [step, NONE] as const);
      open.skip &&= fits({ prints: new Map([...signs.prints, ...own]) });
    }
    if (budget.left < 0) return undefined;
    return {
      ...found,
      whoFailed: () => whoFailed(plan, steps, ending, signs, found.checks, budget),
      own: trust === 'order' ? signs.lines : [],
      trust,
    };
  }
  return undefined;
}

/** The checks that a loop begins again only until they pass. */
function untilPassed(plan: CommandPlan, budget: Budget): number[] {
  const out = new Set<number>();
  for (const loop of loopsIn(plan.body)) {
    const steps = [...stepsIn(loop)];
    if (steps.length > MAX_RETRY) continue;
    for (const { check } of steps)
      if (check !== undefined && !canPassTwice(loop, steps, check, budget)) out.add(check);
    if (out.size > MAX_RETRIED) return [];
  }
  return [...out];
}

function canPassTwice(body: Plan, steps: readonly Step[], check: number, budget: Budget): boolean {
  // As if it printed a line each time, no other step printed one, and two were recorded.
  const signs = noSigns('order');
  signs.lines = [0, 1];
  signs.ends = new Map([[check, 'ok']]);
  for (const step of steps) {
    if (step.check === check) signs.prints.set(step, all(ANYWHERE));
    else if (step.tells) {
      signs.prints.set(step, NONE);
      signs.free.add(step);
    }
  }
  const loop = { body, checks: [], works: [], handed: [], asked: [] };
  return follow(loop, { lines: [], complete: true }, signs, budget) !== undefined;
}

/** Which checks alone would explain that something failed. */
function whoFailed(
  plan: CommandPlan,
  steps: readonly Step[],
  ending: Ending,
  signs: Signs,
  checks: readonly Open[],
  budget: Budget,
): Failures {
  if (ending.ends !== 'bad' && signs.lines.length === 0) return NOBODY;
  const fits = (changed: Partial<Signs>) =>
    follow(plan, ending, { ...signs, ...changed }, budget) !== undefined;
  const ends = new Map(signs.ends);
  for (const index of plan.checks.keys()) ends.set(index, 'ok');
  const someFailed = !fits({ ends });
  /** Whether it fits when all ended well, but for this one. */
  const isAlone = (bad?: number) =>
    fits({
      well: new Set(steps.filter(({ check }) => check === undefined)),
      ends: new Map(plan.checks.map((_, index) => [index, index === bad ? 'bad' : 'ok'])),
    });
  const mayFail = checks.flatMap(({ fail }, index) => (fail ? [index] : []));
  const isOpen = mayFail.length > MAX_SUSPECTS || isAlone();
  return { someFailed, suspects: isOpen ? [] : mayFail.filter(isAlone) };
}

type Budget = { left: number };
type Found = Pick<Conclusion, 'checks' | 'works' | 'tellers'>;

/** Walks through the command for each status that a shell can have handed on, or asked for. */
function follow(
  plan: Pick<CommandPlan, 'body' | 'checks' | 'works' | 'handed' | 'asked'>,
  ending: Ending,
  signs: Signs,
  budget: Budget,
): Found | undefined {
  const handed = [...new Set([...plan.handed, ...plan.asked])].filter((id) => {
    const known = signs.statuses.get(id);
    return !known || (known.ok && known.bad);
  });
  let worlds: Array<ReadonlyMap<number, Fits>> = [signs.statuses];
  if (handed.length <= MAX_HANDED)
    for (const id of handed) {
      // What is handed on is how the command ended, so its number is that of the command.
      const failed = plan.handed.includes(id) ? { ...BAD, code: ending.code } : BAD;
      worlds = worlds.flatMap((world) => [OK, failed].map((fits) => new Map(world).set(id, fits)));
    }
  let out: Found | undefined;
  for (const statuses of worlds) {
    const walk = new Walk(plan, signs, statuses, budget);
    if (!walk.follow(plan.body, ending)) continue;
    const { checks, works, tellers } = walk;
    for (const [step, at] of out?.tellers ?? [])
      tellers.set(step, union(at, tellers.get(step) ?? NOWHERE));
    out = {
      checks: out?.checks.map((one, i) => joinCheck(one, checks[i] ?? one)) ?? checks,
      works: out?.works.map((one, i) => joinWork(one, works[i] ?? one)) ?? works,
      tellers,
    };
  }
  return out;
}

type Went = Pick<Open, 'pass' | 'fail' | 'skip'>;
const join = <T extends Went>(a: T, b: T): T => ({
  ...b,
  ...a,
  pass: a.pass || b.pass,
  fail: a.fail || b.fail,
  skip: a.skip || b.skip,
});
const joinCheck = (a: Open, b: Open): Open => ({
  ...join(a, b),
  at: union(a.at, b.at),
  // In a world in which it did not fail there is no number.
  code: !a.fail ? b.code : !b.fail || a.code === b.code ? a.code : undefined,
});
const joinWork = (a: OpenWork, b: OpenWork): OpenWork => ({
  ...join(a, b),
  after: Math.max(a.after, b.after),
});

/** What fits where a run leaves a shell, a function or a loop before its end. */
interface Exits {
  shell: Fits;
  /** Of a function. */
  call?: Fits;
  /** Behind the loop, and where its next round begins. */
  out: Places;
  next: Places;
}

type LoopPlan = Extract<Plan, { is: 'loop' }>;

/**
 * Whether a part may be left out. Outside: its loop as a whole may be, and then in each round it
 * runs. Inside: also in a round that others run in.
 */
type Missed = false | 'outside' | 'inside';

class Walk {
  readonly checks: Open[];
  readonly works: OpenWork[];
  readonly tellers = new Map<Step, Places>();
  private readonly lates: ReadonlyArray<true | undefined>;
  private readonly planned: CommandPlan['checks'];
  private readonly signs: Signs;
  private readonly statuses: ReadonlyMap<number, Fits>;
  private readonly budget: Budget;
  /** Other programs may have printed such lines too, so any of them may stand between two steps. */
  private readonly isLoose: boolean;
  private isStrict = false;

  // What the first pass found of each part: what fits behind it and before it, what fits where a
  // part of a list is left out, and what fits where it is left.
  private readonly behind = new Map<Plan, Fits>();
  private readonly before = new Map<Plan, Fits>();
  private readonly passed = new Map<Plan, Fits[]>();
  private readonly exits = new Map<Plan, Exits>();

  // What the second pass knows where it stands.
  /** Goes on by one with each step, so that it tells what came before what. */
  private clock = 0;
  /** The works that it came past, in this order. */
  private readonly done: OpenWork[] = [];
  /** Works that go on beside what follows, and those for which no shell waits. */
  private running = new Set<OpenWork>();
  private readonly abandoned = new Set<OpenWork>();
  private isInLoop = false;
  /** Where runs left a shell, a function or a loop before its end. */
  private left = { shell: NONE, call: NONE, loop: NOWHERE };

  constructor(
    { checks, works }: Pick<CommandPlan, 'checks' | 'works'>,
    signs: Signs,
    statuses: ReadonlyMap<number, Fits>,
    budget: Budget,
  ) {
    this.signs = signs;
    this.statuses = statuses;
    this.budget = budget;
    this.isLoose = signs.trust !== 'order';
    const none = { pass: false, fail: false, skip: true };
    this.checks = checks.map(() => ({ ...none, at: NOWHERE, begins: 0 }));
    this.works = works.map(() => ({ ...none, ends: 0, after: -1 }));
    this.lates = works.map(({ late }) => late);
    this.planned = checks;
  }

  /** Whether some run of the command fits. */
  follow(plan: Plan, { ends, code, strict = false }: Ending): boolean {
    this.isStrict = strict;
    const last = this.isLoose ? ANYWHERE : behindLines(this.signs.lines.length);
    const end = both(all(last), ends === undefined ? all(ANYWHERE) : ends === 'ok' ? OK : BAD);
    if (ends === 'bad') end.code = code;
    const start = this.fitsFrom(plan, end, { shell: end, out: NOWHERE, next: NOWHERE });
    const begin = behindLines(0);
    if (!common(start.ok, begin)) return false;
    this.comesTo(plan, { ok: begin, bad: NOWHERE }, false);
    for (const work of [...this.running, ...this.abandoned]) work.ends = Number.POSITIVE_INFINITY;
    this.order();
    return true;
  }

  /** Finds for each work the last check that began before it ended. */
  private order(): void {
    const checks = this.checks
      .map(({ begins }, index) => ({ begins, index }))
      .filter(({ begins }) => begins > 0)
      .sort((a, b) => a.begins - b.begins);
    let next = 0;
    let after = -1;
    for (const work of this.works.toSorted((a, b) => a.ends - b.ends)) {
      for (; (checks[next]?.begins ?? Number.POSITIVE_INFINITY) < work.ends; next += 1)
        after = Math.max(after, checks[next]?.index ?? -1);
      work.after = after;
    }
  }

  // The first pass, from the end.

  /** From which places on the record fits when this part begins, by the status before it. */
  private fitsFrom(plan: Plan, then: Fits, exits: Exits): Fits {
    this.budget.left -= 1;
    if (this.budget.left < 0) return NONE;
    const behind = both(then, this.endsOf(plan));
    this.behind.set(plan, behind);
    this.exits.set(plan, exits);
    let start = this.begin(plan, behind, exits);
    if (plan.is === 'step' && plan.keeps && plan.id !== undefined)
      start = both(start, this.statusOf({ kept: plan.id }));
    this.before.set(plan, start);
    return start;
  }

  /** How a part can have ended, whatever comes after it. */
  private endsOf(plan: Plan): Fits {
    let ends = this.signs.well.has(plan) ? OK : all(ANYWHERE);
    if (plan.went) ends = both(ends, plan.went === 'ok' ? OK : BAD);
    if (plan.id !== undefined && !(plan.is === 'step' && plan.keeps))
      ends = both(ends, this.statusOf({ of: plan.id }));
    if (plan.is !== 'step') return ends;
    const said = plan.check === undefined ? undefined : this.signs.ends.get(plan.check);
    if (said || plan.ends !== 'any') ends = both(ends, (said ?? plan.ends) === 'ok' ? OK : BAD);
    return ends;
  }

  private statusOf(status: Status): Fits {
    const id = typeof status === 'string' ? undefined : 'of' in status ? status.of : status.kept;
    return (id === undefined ? undefined : this.statuses.get(id)) ?? all(ANYWHERE);
  }

  private begin(plan: Plan, behind: Fits, exits: Exits): Fits {
    switch (plan.is) {
      case 'step':
        return this.stepFrom(plan, behind);
      case 'leave': {
        if (plan.how === 'break') return all(exits.out);
        if (plan.how === 'continue') return all(exits.next);
        const ways = this.leaves(plan, exits);
        const goesOn = this.goesOn(plan, exits, behind);
        const from = plan.code === 'last' ? ways : all(some(ways));
        return goesOn ? either(from, all(goesOn)) : from;
      }
      case 'list':
        return this.listFrom(plan, plan.items, behind, exits);
      case 'not':
        return this.fitsFrom(plan.body, swapped(behind), exits);
      case 'shell': {
        const shell = plan.loose ? all(some(behind), 'next-command') : behind;
        return this.as(plan, () =>
          this.fitsFrom(plan.body, shell, { shell, out: NOWHERE, next: NOWHERE }),
        );
      }
      case 'call':
        return this.fitsFrom(plan.body, behind, { ...exits, call: behind });
      case 'pipe':
        return this.pipeFrom(plan.parts, plan.anyFails === true, behind, exits);
      case 'if': {
        let next = plan.other ? this.fitsFrom(plan.other, behind, exits) : all(behind.ok);
        for (const { test, body } of plan.arms.toReversed()) {
          const taken = this.fitsFrom(body, behind, exits);
          next = this.fitsFrom(test, { ok: some(taken), bad: some(next), why: 'fallback' }, exits);
        }
        return next;
      }
      case 'case': {
        const arms = plan.arms.map((arm) => this.fitsFrom(arm, behind, exits));
        return arms.reduce(either, plan.all ? NONE : all(behind.ok));
      }
      case 'loop':
        return this.loopFrom(plan, behind, exits);
    }
  }

  private stepFrom(plan: Step, behind: Fits): Fits {
    const { asks } = plan;
    const prints = this.signs.prints.get(plan);
    if (prints) {
      const next = both(all(beforeLine(some(behind))), prints);
      // With lines of other programs between them, it is reached from every line before.
      const from = this.isLoose
        ? { ...next, ok: backward(next.ok), bad: backward(next.bad) }
        : next;
      return this.signs.free.has(plan) ? either(from, all(some(behind))) : from;
    }
    if (plan.tells && this.signs.trust !== 'none')
      return all(backward(some(behind), this.signs.results));
    if (!asks) return all(some(behind));
    const ways = asks.zero ? { ...behind, code: undefined } : swapped(behind);
    return asks.status === 'last' ? ways : all(some(both(ways, this.statusOf(asks.status))));
  }

  private pipeFrom(parts: readonly Plan[], anyFails: boolean, behind: Fits, exits: Exits): Fits {
    const last = parts.length - 1;
    const mayFail = parts.filter((part) => !this.endsWell(part));
    let next = all(some(behind));
    for (const [i, part] of [...parts.entries()].toReversed()) {
      const at = some(next);
      let own = i === last ? behind : all(at, 'pipe');
      // With `pipefail` it can end well, and another part be the one that failed.
      if (anyFails) {
        const isOther = mayFail.some((other) => other !== part);
        const ok = isOther ? some(behind) : behind.ok;
        own = { ...behind, ok: common(ok, at), bad: common(behind.bad, at) };
        // The number is that of the last one that failed.
        if (mayFail.at(-1) !== part) own.code = undefined;
      }
      // The last part runs in the shell itself in zsh, and in one of its own in bash.
      const inner =
        i === last
          ? { ...exits, shell: either(exits.shell, own) }
          : { shell: own, out: NOWHERE, next: NOWHERE };
      const start = this.fitsFrom(part, own, inner);
      // `$?` in the first part is the status of what ran before the pipe.
      next = i === 0 ? start : all(some(start));
    }
    return next;
  }

  private endsWell(plan: Plan): boolean {
    return plan.is === 'step' && (plan.ends === 'ok' || this.signs.well.has(plan));
  }

  private loopFrom(plan: LoopPlan, behind: Fits, exits: Exits): Fits {
    const { test, body, until } = plan;
    const end = some(behind);
    const round = (again: Places): Fits => {
      const inner: Exits = { ...exits, out: behind.ok, next: union(again, end) };
      if (!test) {
        const ways = { ok: union(behind.ok, again), bad: union(behind.bad, again) };
        return this.fitsFrom(body, { ...ways, why: 'next-command' }, inner);
      }
      const go = some(this.fitsFrom(body, all(again, 'next-command'), inner));
      const ways = until ? { ok: end, bad: go } : { ok: go, bad: end };
      return this.fitsFrom(test, { ...ways, why: 'next-command' }, inner);
    };
    let again = NOWHERE;
    let start = round(again);
    // Another round can begin wherever a round can. Goes on until that adds no place.
    while (union(some(start), again) !== again) {
      again = union(some(start), again);
      start = round(again);
    }
    return test || plan.once ? start : either(start, all(behind.ok));
  }

  private isTop = (plan: Leave, exits: Exits) => plan.how === 'exit' || !exits.call;

  /** What fits when a shell or a function is left here, by the status it is left with. */
  private leaves(plan: Leave, exits: Exits): Fits {
    const to = this.isTop(plan, exits) ? exits.shell : (exits.call ?? exits.shell);
    const { code, number } = plan;
    if (code === 'ok') return both(to, OK);
    // `exit 3` is not how a command came to its end that ended with 1.
    const isOther = to.code !== undefined && number !== undefined && number !== to.code;
    if (code === 'bad') return isOther ? NONE : both(to, BAD);
    return typeof code === 'string' ? to : both(to, this.statusOf(code));
  }

  /** Bash goes on behind a `return` that stands in no function. */
  private goesOn(plan: Leave, exits: Exits, behind: Fits): Places {
    return plan.how === 'return' && !exits.call ? behind.bad : NOWHERE;
  }

  private listFrom(plan: Plan, items: readonly PlanItem[], behind: Fits, exits: Exits): Fits {
    /** What fits where each part ends or is left out, by the status that stands then. */
    const passed: Fits[] = [];
    let start = behind;
    for (const [i, item] of [...items.entries()].toReversed()) {
      const { joint } = item;
      const past = passed[i + 1] ?? NONE;
      let next = start;
      if (i < items.length - 1) {
        if (joint === '&&') next = { ...past, ok: start.ok };
        else if (joint === '||') next = { ...start, ok: past.ok, why: 'fallback' };
        else next = { ...start, why: 'next-command' };
      }
      passed[i] = next;
      let own = next;
      if (joint === '&') own = all(next.ok, 'background');
      else if (item.stops) {
        const stopped = both(exits.shell, BAD);
        own = { ...(this.isStrict ? stopped : either(stopped, next)), ok: next.ok, why: next.why };
      }
      const begun = this.fitsFrom(item.plan, own, exits);
      start = joint === '&' ? all(some(begun)) : begun;
    }
    this.passed.set(plan, passed);
    return start;
  }

  /** In a shell that the command starts itself `set -e` does what it says. */
  private as(plan: Extract<Plan, { is: 'shell' }>, run: () => Fits): Fits {
    const { isStrict } = this;
    this.isStrict ||= plan.own === true;
    const fits = run();
    this.isStrict = isStrict;
    return fits;
  }

  // The second pass, from the beginning.

  /** Where a run can be behind this part, by the status that it came to. */
  private comesTo(plan: Plan, arrives: Fits, missed: Missed): Fits {
    const begins = both(arrives, this.before.get(plan) ?? NONE);
    const ends = this.goThrough(plan, begins, missed);
    // A block that prints all of it into a file.
    if (plan.work !== undefined && plan.is !== 'step' && some(begins))
      this.noteWork(plan.work, { ok: behindLines(0), bad: NOWHERE }, missed);
    return ends;
  }

  private goThrough(plan: Plan, here: Fits, missed: Missed): Fits {
    const behind = this.behind.get(plan) ?? NONE;
    const exits = this.exits.get(plan);
    const at = some(here);
    this.budget.left -= 1;
    if (!exits || !at || this.budget.left < 0) return NONE;
    switch (plan.is) {
      case 'step':
        return this.throughStep(plan, here, behind, missed);
      case 'leave': {
        if (plan.how === 'break' || plan.how === 'continue') {
          this.left.loop = union(this.left.loop, at);
          return NONE;
        }
        const ways = both(this.leaves(plan, exits), plan.code === 'last' ? here : all(at));
        const what = this.isTop(plan, exits) ? 'shell' : 'call';
        this.left[what] = either(this.left[what], ways);
        return { ok: NOWHERE, bad: common(at, this.goesOn(plan, exits, behind)) };
      }
      case 'list':
        return this.throughList(plan, plan.items, here, missed, exits);
      case 'not': {
        return swapped(this.comesTo(plan.body, here, missed));
      }
      case 'shell':
        return this.within(['shell', 'call', 'loop'], behind, () =>
          this.alone(() => this.as(plan, () => this.comesTo(plan.body, here, missed))),
        );
      case 'call':
        return this.within(['call'], behind, () => this.comesTo(plan.body, here, missed));
      case 'pipe':
        return this.throughPipe(plan, here, behind, missed);
      case 'if': {
        let now = here;
        let out = NONE;
        let past = missed;
        for (const { test, body } of plan.arms) {
          const asked = this.comesTo(test, now, this.isLeft() ? 'inside' : past);
          const isOpen = asked.bad !== NOWHERE || this.isLeft();
          const taken = this.comesTo(body, both(asked, OK), isOpen ? 'inside' : past);
          out = either(out, taken);
          if (asked.ok !== NOWHERE) past = 'inside';
          now = both(asked, BAD);
        }
        const rest = plan.other
          ? this.comesTo(plan.other, now, this.isLeft() ? 'inside' : past)
          : { ok: common(now.bad, behind.ok), bad: NOWHERE };
        return either(out, rest);
      }
      case 'case': {
        const past = plan.arms.length > 1 || !plan.all ? 'inside' : missed;
        const ends = plan.arms.map((arm) => this.comesTo(arm, here, past));
        const none = { ok: common(at, behind.ok), bad: NOWHERE };
        return ends.reduce(either, plan.all ? NONE : none);
      }
      case 'loop':
        return this.throughLoop(plan, here, behind, missed);
    }
  }

  private throughStep(plan: Step, here: Fits, behind: Fits, missed: Missed): Fits {
    const { asks } = plan;
    const at = some(here);
    if (asks) {
      const ways = asks.status === 'last' ? here : both(all(at), this.statusOf(asks.status));
      return both(behind, asks.zero ? ways : swapped(ways));
    }
    const { results } = this.signs;
    const prints = this.signs.prints.get(plan);
    let to = at;
    if (prints) {
      const from = this.isLoose ? { ok: onward(here.ok), bad: onward(here.bad) } : here;
      const over = overLine(some(both(from, prints)));
      to = this.signs.free.has(plan) ? union(over, at) : over;
    } else if (plan.tells && this.signs.trust !== 'none') to = onward(at, results);
    const ends = both(behind, all(to));
    if (plan.tells)
      this.noteTeller(plan, common(onward(at, results), backward(some(ends), results)));
    if (plan.waits) {
      for (const work of this.running) work.ends = this.tick();
      this.running.clear();
    }
    const isLate = plan.work !== undefined && this.lates[plan.work];
    if (plan.work !== undefined && !isLate) this.noteWork(plan.work, ends, missed);
    const check = plan.check === undefined ? undefined : this.checks[plan.check];
    if (check) {
      // Of several rounds that failed the number is only known when it was the same.
      if (ends.bad) check.code = check.fail && check.code !== ends.code ? undefined : ends.code;
      note(check, ends, missed);
      check.why ??= behind.why;
      // What it prints comes after the line with which its script begins.
      if (!this.planned[plan.check ?? -1]?.elsewhere)
        check.at = union(check.at, plan.begins ? to : at);
      // In a loop it is the last round that counts, unless this one may be left out.
      if (missed !== 'inside' || check.begins === 0) check.begins = this.tick();
    }
    if (plan.work !== undefined && isLate) this.noteWork(plan.work, ends, missed);
    for (const index of plan.shows ?? []) {
      const shown = this.checks[index];
      if (shown) shown.at = union(shown.at, at);
    }
    return ends;
  }

  private noteTeller(step: Step, at: Places): void {
    if (at) this.tellers.set(step, union(at, this.tellers.get(step) ?? NOWHERE));
  }

  private noteWork(index: number, ends: Fits, missed: Missed): void {
    const work = this.works[index];
    if (!work) return;
    note(work, ends, missed);
    work.ends = this.tick();
    this.done.push(work);
  }

  private tick(): number {
    this.clock += 1;
    return this.clock;
  }

  private throughPipe(
    plan: Extract<Plan, { is: 'pipe' }>,
    here: Fits,
    behind: Fits,
    missed: Missed,
  ): Fits {
    let now = here;
    const last = plan.parts.length - 1;
    // They run at the same time, so what one changes may come after the next one has begun.
    const lastCheck = plan.parts.findLastIndex((part) =>
      [...stepsIn(part)].some(({ check }) => check !== undefined),
    );
    const beside: OpenWork[] = [];
    for (const [i, part] of plan.parts.entries()) {
      const from = this.done.length;
      const kinds = i < last ? (['shell', 'call', 'loop'] as const) : [];
      const end = this.within(kinds, all(ANYWHERE), () =>
        this.alone(() => this.comesTo(part, now, missed)),
      );
      const exits = i < last ? NOWHERE : some(this.left.shell);
      now = plan.anyFails || i < last ? all(some(end)) : either(end, all(exits));
      if (i < lastCheck) beside.push(...this.done.slice(from));
    }
    for (const work of beside) work.ends = this.tick();
    return both(now, behind);
  }

  private throughLoop(plan: LoopPlan, here: Fits, behind: Fits, missed: Missed): Fits {
    const { test, body, until, once } = plan;
    let at = some(here);
    let out = test || once ? NOWHERE : at;
    const wasLeft = this.left.loop;
    const wasInLoop = this.isInLoop;
    this.left.loop = NOWHERE;
    this.isInLoop = true;
    let before = NOWHERE;
    // The second round shows what a change does to a check of the round before.
    for (let round = 0; union(at, before) !== before || round < 2; round += 1) {
      before = at;
      let enter = at;
      let isOpen = !test && !once && some(behind) !== NOWHERE;
      if (test) {
        const asked = this.comesTo(test, all(at), missed);
        enter = until ? asked.bad : asked.ok;
        const end = until ? asked.ok : asked.bad;
        out = union(out, end);
        isOpen = end !== NOWHERE;
      }
      const past =
        isOpen && (missed === 'inside' || !wasInLoop) ? 'outside' : isOpen ? 'inside' : missed;
      const went = this.comesTo(body, all(enter), this.isLeft() ? 'inside' : past);
      const end = union(some(went), this.left.loop);
      out = union(out, end);
      at = union(at, end);
    }
    // What a loop asks, it asks again behind its last round.
    if (test) this.comesTo(test, all(at), missed);
    this.left.loop = wasLeft;
    this.isInLoop = wasInLoop;
    return both(all(out), behind);
  }

  private throughList(
    plan: Plan,
    items: readonly PlanItem[],
    arrives: Fits,
    missed: Missed,
    exits: Exits,
  ): Fits {
    const passed = this.passed.get(plan) ?? [];
    let now = arrives;
    for (const [i, item] of items.entries()) {
      const joint = items[i - 1]?.joint;
      // With which status a part is left out, and with which it is reached.
      const past = joint === '&&' ? both(now, BAD) : joint === '||' ? both(now, OK) : NONE;
      const comes = joint === '&&' ? both(now, OK) : joint === '||' ? both(now, BAD) : now;
      const goesPast = both(past, passed[i] ?? NONE);
      const from = this.done.length;
      const isOpen = some(goesPast) !== NOWHERE || this.isLeft();
      let out = this.comesTo(item.plan, comes, isOpen ? 'inside' : missed);
      if (item.joint === '&') {
        for (const work of this.done.slice(from)) this.running.add(work);
        // What it prints comes among the lines of all that follows.
        for (const step of stepsIn(item.plan)) {
          const check = step.check === undefined ? undefined : this.checks[step.check];
          if (check) check.at = onward(check.at);
          this.noteTeller(step, onward(this.tellers.get(step) ?? NOWHERE));
        }
      }
      if (item.stops) {
        this.left.shell = either(this.left.shell, both(out, both(exits.shell, BAD)));
        if (this.isStrict) out = both(out, OK);
      }
      now = item.joint === '&' ? { ok: some(out), bad: NOWHERE } : either(out, goesPast);
    }
    return now;
  }

  private isLeft = () =>
    some(this.left.shell) !== NOWHERE ||
    some(this.left.call) !== NOWHERE ||
    this.left.loop !== NOWHERE;

  /** What a shell or a function comes to, also where it is left before its end. */
  private within(
    kinds: ReadonlyArray<'shell' | 'call' | 'loop'>,
    behind: Fits,
    run: () => Fits,
  ): Fits {
    const outer = this.left;
    this.left = { ...outer };
    for (const kind of kinds)
      if (kind === 'loop') this.left.loop = NOWHERE;
      else this.left[kind] = NONE;
    let end = run();
    const { left } = this;
    this.left = { ...left };
    for (const kind of kinds) {
      if (kind === 'loop') this.left.loop = outer.loop;
      else {
        end = either(end, left[kind]);
        this.left[kind] = outer[kind];
      }
    }
    return both(end, behind);
  }

  /** A shell waits only for what it started itself. */
  private alone(run: () => Fits): Fits {
    const outer = this.running;
    this.running = new Set();
    const ends = run();
    for (const work of this.running) this.abandoned.add(work);
    this.running = outer;
    return ends;
  }
}

/** For what ends well where its part does not: `! npm test`. */
const swapped = ({ ok, bad, why }: Fits): Fits => ({ ok: bad, bad: ok, why });

/** Takes in one more way that a check or a work can have gone. */
function note(one: Went, ends: Fits, missed: Missed): void {
  one.pass ||= ends.ok !== NOWHERE;
  one.fail ||= ends.bad !== NOWHERE;
  one.skip &&= missed !== false;
}
