import { runsNoScript } from './checkTable.ts';
import type { CommandPlan, Leave, Plan, PlanItem, Status, Step } from './planCommand.ts';

/**
 * Holds a command against its record, by one rule: a run of the command fits when its steps print
 * the lines that were recorded, in this order, and when it ends as recorded. A check passed when it
 * ran and passed in every run that fits. Two passes over the plan find what the runs that fit have
 * in common: one from the end, to learn from where the end can be reached, and one from the
 * beginning, to learn what can be reached. Neither tries the runs one by one.
 */
export interface Open {
  /** In some run that fits it passed. */
  pass: boolean;
  fail: boolean;
  /** In some run that fits it was left out. */
  skip: boolean;
  /** What keeps the exit code of the command from telling its result. */
  why?: Hider;
  /** Between which of the recorded lines it ran, as bits. */
  at: number;
  /** When its last run began. */
  begins: number;
}

export type Hider = 'pipe' | 'fallback' | 'next-command' | 'background' | 'negation';

/** What the record says about the end of a command. */
export interface Ending {
  ends?: 'ok' | 'bad';
  code?: number;
  /** What it printed, line by line. */
  lines: readonly string[];
  /** Nothing of it is missing. */
  complete: boolean;
  /** `set -e` ends it. Claude Code starts zsh in a way that makes it do nothing. */
  strict?: boolean;
}

/**
 * How far the printed lines are believed. Words: another program may have printed the same line.
 * None: only the exit code counts.
 */
export type Trust = 'order' | 'words' | 'none';

/** What became of a step that changes files. */
export interface OpenWork {
  pass: boolean;
  fail: boolean;
  skip: boolean;
  ends: number;
  /** The last check, by its number, that may have begun before this ended. -1: none. */
  after: number;
}

export interface Conclusion {
  checks: Open[];
  works: OpenWork[];
  whoFailed: () => Failures;
  /** The numbers of the lines that steps of the command printed themselves. */
  own: readonly number[];
  trust: Trust;
}

/** For each status, after how many of the recorded lines the rest of the command fits, as bits. */
interface Ways {
  ok: number;
  bad: number;
  why?: Hider;
}

const NONE: Ways = { ok: 0, bad: 0 };
const OK: Ways = { ok: -1, bad: 0 };
const BAD: Ways = { ok: 0, bad: -1 };
/** A way whatever the status is. */
const some = ({ ok, bad }: Ways) => ok | bad;
const both = (a: Ways, b: Ways): Ways => ({ ...a, ok: a.ok & b.ok, bad: a.bad & b.bad });
const either = (a: Ways, b: Ways): Ways => ({ ok: a.ok | b.ok, bad: a.bad | b.bad });
const all = (way: number, why?: Hider): Ways => ({ ok: way, bad: way, ...(why ? { why } : {}) });
const MAX_LINES = 30;
const MAX_FORMS = 100;
const MAX_KEPT = 3;

/** What a check said about itself. */
export interface Said {
  /** How it ended. */
  end?: 'ok' | 'bad' | undefined;
  /** Where in the output it said so. */
  line?: number | undefined;
}

/**
 * Undefined: the record contradicts what was understood of the command, so that nothing follows
 * from it.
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
    const signs = readSigns(plan, steps, ending, trust, said, budget);
    const found = follow(plan, ending, signs);
    if (!found) continue;
    if (budget.left < 0) return undefined;
    const whoFailed = () => {
      if (ending.ends !== 'bad' && signs.lines.length === 0) return NOBODY;
      const ends = new Map(signs.ends);
      // Of a script nobody knows whether it checks anything.
      for (const [index, { script }] of plan.checks.entries()) if (!script) ends.set(index, 'ok');
      const someFailed = !follow(plan, ending, { ...signs, ends });
      // Something failed when all cannot have ended well. Which check alone would explain that?
      const well = (bad?: number): Signs => ({
        ...signs,
        ended: new Set(steps.filter(({ check }) => check === undefined)),
        ends: new Map(plan.checks.map((_, index) => [index, index === bad ? 'bad' : 'ok'])),
      });
      const mayFail = found.checks.flatMap(({ fail }, index) => (fail ? [index] : []));
      if (mayFail.length > MAX_SUSPECTS || follow(plan, ending, well()))
        return { someFailed, suspects: [] };
      return { someFailed, suspects: mayFail.filter((index) => follow(plan, ending, well(index))) };
    };
    return { ...found, whoFailed, own: trust === 'order' ? signs.lines : [], trust };
  }
  return undefined;
}

export interface Failures {
  /** In every run that fits one of the checks failed. */
  someFailed: boolean;
  /** Something failed, and each of these checks alone would explain it. */
  suspects: readonly number[];
}

export const NOBODY: Failures = { someFailed: false, suspects: [] };

const MAX_SUSPECTS = 8;
/** How often each step may be asked, on average. Loops in loops in loops would need more. */
const ROUNDS = 40;

/** A program or the shell complains: `cp: x: No such file`, `(eval):cd:1: no such file`. */
const COMPLAINT = /^(?:(?:\(eval\)|\S*(?:zsh|bash|sh)):(?: line)? ?(?:\d+: )?)?(\w+)(?::\d+)?: /;
const BY_GIT = /^(?:fatal|error|usage): /;

/** What the recorded lines say about the steps. */
interface Signs {
  /** Steps that would have complained of a failure. */
  ended: Set<Plan>;
  /** Which recorded lines a step can have printed, by the status that it found. */
  prints: Map<Plan, Ways>;
  /** Its line may be missing, because a program cuts the output. */
  free: Set<Plan>;
  /** The status that a step kept. */
  statuses: Map<number, Ways>;
  /** How checks ended by their own words. */
  ends: ReadonlyMap<number, 'ok' | 'bad'>;
  lines: number[];
  /** Other programs may have printed such lines too. */
  isLoose: boolean;
  /** The printed lines count. */
  hears: boolean;
  budget: { left: number };
}

function readSigns(
  plan: CommandPlan,
  steps: readonly Step[],
  { lines, complete }: Ending,
  trust: Trust,
  said: ReadonlyMap<number, Said>,
  budget: Signs['budget'],
): Signs {
  const signs: Signs = {
    ends: new Map([...said].flatMap(([index, { end }]) => (end ? [[index, end]] : []))),
    ended: new Set(),
    prints: new Map(),
    free: new Set(),
    statuses: new Map(),
    lines: [],
    isLoose: trust !== 'order',
    hears: trust !== 'none',
    budget,
  };
  if (trust === 'none') return signs;
  if (complete) {
    const complaints = new Set(lines.map((line) => COMPLAINT.exec(line)?.[1]));
    if (lines.some((line) => BY_GIT.test(line))) complaints.add('git');
    for (const one of plan.told ?? []) complaints.delete(one);
    for (const step of steps)
      if (step.loud && step.ends !== 'bad' && !complaints.has(step.loud)) signs.ended.add(step);
  }
  const alike = Map.groupBy(
    steps.filter(({ says }) => says),
    ({ says }) => says?.line ?? '',
  );
  const seen = new Map<number, Array<{ steps: Step[]; number?: number }>>();
  const nothing = () => readSigns(plan, steps, { lines, complete }, 'none', said, budget);
  if (alike.size > MAX_FORMS) return nothing();
  for (const [form, group] of alike) {
    const whole = new RegExp(`^${form}\\s*$`);
    const part = new RegExp(form);
    const found = lines.flatMap((line, at) => (part.test(line) ? [{ line, at }] : []));
    // Printed behind other words, or by a step behind the shell, a line says nothing.
    const isPlain = found.every(({ line }) => whole.test(line));
    if (!isPlain || group.some(({ says }) => says?.behind)) continue;
    for (const step of group) {
      signs.prints.set(step, NONE);
      if (!complete || step.says?.shown !== 'all') signs.free.add(step);
    }
    for (const { line, at } of found) {
      const text = whole.exec(line)?.[1];
      const number = text ? Number(text) : undefined;
      const one = { steps: group, ...(number === undefined ? {} : { number }) };
      seen.set(at, [...(seen.get(at) ?? []), one]);
    }
  }
  // Where a package manager says which script it begins, one that it does not name never began.
  const scripts = steps.flatMap((step) => {
    if (!step.begins || !complete) return [];
    const form = new RegExp(`^${step.begins.line}\\s*$`);
    return { step, at: lines.flatMap((line, at) => (form.test(line) ? [at] : [])) };
  });
  const isMissing = lines.some((line) => /missing script/i.test(line));
  if (scripts.length <= MAX_LINES && scripts.some(({ at }) => at.length > 0))
    for (const { step, at } of scripts) {
      if (at.length === 0 && !isMissing) signs.prints.set(step, NONE);
      const [line, another] = at;
      if (line === undefined || another !== undefined || seen.has(line)) continue;
      // Only what ran before it can have printed the same line, and it runs no script.
      if (!step.begins?.behind?.every((form) => isClosed(form, lines))) continue;
      signs.prints.set(step, NONE);
      seen.set(line, [{ steps: [step] }]);
    }
  if (trust === 'order' && said.size > 0) {
    // A check that printed a result ran.
    const byCheck = Map.groupBy(steps, ({ check = -1 }) => check);
    for (const [index, { line }] of said) {
      const [step, other] = byCheck.get(index) ?? [];
      if (line === undefined || !step || other || plan.checks[index]?.again) continue;
      if (signs.prints.has(step)) continue;
      signs.prints.set(step, NONE);
      seen.set(line, [{ steps: [step] }]);
    }
  }
  signs.lines = [...seen.keys()].sort((a, b) => a - b);
  if (signs.lines.length > MAX_LINES) return nothing();
  const numbers = new Map<number, Ways>();
  for (const [index, at] of signs.lines.entries())
    for (const { steps, number } of seen.get(at) ?? []) {
      const bit = 1 << index;
      const ways =
        number === undefined ? all(bit) : number === 0 ? { ok: bit, bad: 0 } : { ok: 0, bad: bit };
      for (const step of steps) {
        const status = step.says?.status;
        const later =
          typeof status === 'object' ? ('of' in status ? status.of : status.kept) : undefined;
        const own = later === undefined && status !== undefined ? ways : all(bit);
        signs.prints.set(step, either(signs.prints.get(step) ?? NONE, own));
        // One step with these words, or the same number each time.
        if (later !== undefined && number !== undefined)
          numbers.set(later, either(numbers.get(later) ?? NONE, number === 0 ? OK : BAD));
      }
    }
  for (const [id, ways] of numbers) signs.statuses.set(id, ways);
  return signs;
}

/** Whether a script ran once, by its line, and its text behind that line runs no other script. */
function isClosed(form: string, lines: readonly string[]): boolean {
  const begins = new RegExp(`^${form}\\s*$`);
  const at = lines.findIndex((line) => begins.test(line));
  const isOnce =
    at >= 0 &&
    !lines.some((line, i) => (i > at && begins.test(line)) || /^> \S+@\S+ post/.test(line));
  const text = lines[at + 1] ?? '';
  return isOnce && text.startsWith('> ') && runsNoScript(text.slice(2));
}

/** All steps of a plan, in their order. */
export function* stepsIn(plan: Plan): Generator<Step> {
  if (plan.is === 'step') yield plan;
  else for (const part of partsOf(plan)) yield* stepsIn(part);
}

function partsOf(plan: Plan): Plan[] {
  switch (plan.is) {
    case 'list':
      return plan.items.map((item) => item.plan);
    case 'pipe':
      return plan.parts;
    case 'case':
      return plan.arms;
    case 'if':
      return [
        ...plan.arms.flatMap(({ test, body }) => [test, body]),
        ...(plan.other ? [plan.other] : []),
      ];
    case 'loop':
      return plan.test ? [plan.test, plan.body] : [plan.body];
    case 'step':
    case 'leave':
      return [];
    default:
      return [plan.body];
  }
}

type Found = Pick<Conclusion, 'checks' | 'works'>;

/** Follows the command for each status that a variable can have held at its end. */
function follow(plan: CommandPlan, ending: Ending, signs: Signs): Found | undefined {
  const handed = [...new Set(plan.handed)].filter((id) => {
    const known = signs.statuses.get(id);
    return !known || (known.ok && known.bad);
  });
  let worlds = [signs.statuses];
  // With more of them their status stays open.
  if (handed.length <= MAX_KEPT)
    for (const id of handed)
      worlds = worlds.flatMap((world) => [OK, BAD].map((ways) => new Map(world).set(id, ways)));
  let out: Found | undefined;
  for (const statuses of worlds) {
    const walk = new Walk(plan, { ...signs, statuses });
    if (!walk.follow(plan.body, ending)) continue;
    const { checks, works } = walk;
    out = {
      checks: out?.checks.map((one, i) => join(one, checks[i] ?? one)) ?? checks,
      works: out?.works.map((one, i) => joinWork(one, works[i] ?? one)) ?? works,
    };
  }
  return out;
}

const together = <T extends Pick<Open, 'pass' | 'fail' | 'skip'>>(a: T, b: T): T => ({
  ...b,
  ...a,
  pass: a.pass || b.pass,
  fail: a.fail || b.fail,
  skip: a.skip || b.skip,
});
const join = (a: Open, b: Open): Open => ({ ...together(a, b), at: a.at | b.at });
const joinWork = (a: OpenWork, b: OpenWork): OpenWork => ({
  ...together(a, b),
  after: Math.max(a.after, b.after),
});

/** What follows when a shell, a function or a loop is left. */
interface Env {
  exit: Ways;
  back?: Ways;
  out: number;
  next: number;
  /** The code of the command, where `exit 3` ends it. */
  code?: number;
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
  private readonly lates: ReadonlyArray<true | undefined>;
  private readonly signs: Signs;
  /** Goes on by one with each step, so that it tells what came before what. */
  private clock = 0;
  /** The works that the walk came past, in this order. */
  private readonly done: OpenWork[] = [];
  /** Works that go on beside what follows, and those for which no shell waits. */
  private running = new Set<OpenWork>();
  private readonly abandoned = new Set<OpenWork>();
  private isInLoop = false;
  private isStrict = false;
  /** What fits after each part, and what fits from its beginning, by the status before it. */
  private readonly after = new Map<Plan, Ways>();
  private readonly starts = new Map<Plan, Ways>();
  private readonly skips = new Map<Plan, Ways[]>();
  private readonly envs = new Map<Plan, Env>();
  /** Runs that left a shell, a function or a loop before its end. */
  private left = { shell: NONE, call: NONE, loop: 0 };

  constructor({ checks, works }: CommandPlan, signs: Signs) {
    this.signs = signs;
    const none = { pass: false, fail: false, skip: true };
    this.checks = checks.map(() => ({ ...none, at: 0, begins: 0 }));
    this.works = works.map(() => ({ ...none, ends: 0, after: -1 }));
    this.lates = works.map(({ late }) => late);
  }

  /** Whether some run of the command fits. */
  follow(plan: Plan, { ends, code, strict = false }: Ending): boolean {
    this.isStrict = strict;
    const { lines, isLoose } = this.signs;
    const last = isLoose ? -1 : 1 << lines.length;
    const end: Ways = { ok: ends === 'bad' ? 0 : last, bad: ends === 'ok' ? 0 : last };
    const env: Env = { exit: end, out: 0, next: 0, ...(code ? { code } : {}) };
    const start = this.before(plan, end, env);
    if (!(start.ok & 1)) return false;
    this.through(plan, { ok: 1, bad: 0 }, false);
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

  private statusOf(status: Status): Ways {
    const id = typeof status === 'string' ? undefined : 'of' in status ? status.of : status.kept;
    return (id === undefined ? undefined : this.signs.statuses.get(id)) ?? all(-1);
  }

  /** How a part can have ended, whatever comes after it. */
  private endsOf(plan: Plan): Ways {
    let ends = this.signs.ended.has(plan) ? OK : all(-1);
    if (plan.id !== undefined && !(plan.is === 'step' && plan.keeps))
      ends = both(ends, this.statusOf({ of: plan.id }));
    if (plan.is !== 'step') return ends;
    const own = plan.check === undefined ? undefined : this.signs.ends.get(plan.check);
    if (own || plan.ends !== 'any') ends = both(ends, (own ?? plan.ends) === 'ok' ? OK : BAD);
    return ends;
  }

  /** From which lines on the record fits when this part begins, by the status before it. */
  private before(plan: Plan, then: Ways, env: Env): Ways {
    this.signs.budget.left -= 1;
    if (this.signs.budget.left < 0) return NONE;
    const after = { ...both(then, this.endsOf(plan)) };
    this.after.set(plan, after);
    this.envs.set(plan, env);
    let start = this.begin(plan, after, env);
    if (plan.is === 'step' && plan.keeps && plan.id !== undefined)
      start = both(start, this.statusOf({ kept: plan.id }));
    this.starts.set(plan, start);
    return start;
  }

  private begin(plan: Plan, after: Ways, env: Env): Ways {
    switch (plan.is) {
      case 'step': {
        const { asks } = plan;
        const prints = this.signs.prints.get(plan);
        if (prints) {
          const next = some(after) >>> 1;
          const lines = { ok: this.reach(next & prints.ok), bad: this.reach(next & prints.bad) };
          return this.signs.free.has(plan) ? either(lines, all(some(after))) : lines;
        }
        if (plan.tells && this.signs.hears) return all(downward(some(after)));
        if (!asks) return all(some(after));
        const ways = asks.zero ? after : { ok: after.bad, bad: after.ok };
        return asks.status === 'last' ? ways : all(some(both(ways, this.statusOf(asks.status))));
      }
      case 'leave': {
        if (plan.how === 'break') return all(env.out);
        if (plan.how === 'continue') return all(env.next);
        const ways = this.leaves(plan, env);
        const goesOn = all(this.goesOn(plan, env, after));
        return either(plan.code === 'last' ? ways : all(some(ways)), goesOn);
      }
      case 'list':
        return this.list(plan, plan.items, after, env);
      case 'not':
        return this.before(plan.body, { ...after, ok: after.bad, bad: after.ok }, env);
      case 'shell': {
        const exit = plan.loose ? all(some(after), 'next-command') : after;
        return this.before(plan.body, exit, { exit, out: 0, next: 0 });
      }
      case 'call':
        return this.before(plan.body, after, { ...env, back: after });
      case 'pipe':
        return this.pipe(plan.parts, plan.anyFails === true, after, env);
      case 'if': {
        let next = plan.other ? this.before(plan.other, after, env) : all(after.ok);
        for (const { test, body } of plan.arms.toReversed()) {
          const taken = this.before(body, after, env);
          next = this.before(test, { ok: some(taken), bad: some(next), why: 'fallback' }, env);
        }
        return next;
      }
      case 'case': {
        const arms = plan.arms.map((arm) => this.before(arm, after, env));
        return arms.reduce(either, plan.all ? NONE : all(after.ok));
      }
      case 'loop':
        return this.loop(plan, after, env);
    }
  }

  /** With lines of other programs between them, a step can be reached from every line before. */
  private reach(way: number): number {
    if (!this.signs.isLoose) return way;
    let out = way;
    for (let by = 1; by < 32; by *= 2) out |= out >>> by;
    return out;
  }

  private pipe(parts: readonly Plan[], anyFails: boolean, after: Ways, env: Env): Ways {
    const last = parts.length - 1;
    const open = parts.filter((part) => !this.endsWell(part));
    let next = all(some(after));
    for (let i = last; i >= 0; i -= 1) {
      const part = parts[i];
      if (!part) continue;
      const way = some(next);
      let own = i === last ? after : all(way, 'pipe');
      // With `pipefail` it can end well, and another part be the one that failed.
      if (anyFails) {
        const ok = open.some((other) => other !== part) ? some(after) : after.ok;
        own = { ...after, ok: ok & way, bad: after.bad & way };
      }
      // The last part runs in the shell itself in zsh, and in one of its own in bash.
      const inner =
        i === last ? { ...env, exit: either(env.exit, own) } : { exit: own, out: 0, next: 0 };
      const start = this.before(part, own, inner);
      // `$?` in the first part is the status of what ran before the pipe.
      next = i === 0 ? start : all(some(start));
    }
    return next;
  }

  private endsWell(plan: Plan): boolean {
    return plan.is === 'step' && (plan.ends === 'ok' || this.signs.ended.has(plan));
  }

  private loop(plan: LoopPlan, after: Ways, env: Env): Ways {
    const { test, body, until } = plan;
    const round = (again: number): Ways => {
      const inner: Env = { ...env, out: after.ok, next: again | some(after) };
      if (!test) {
        const ways = { ok: after.ok | again, bad: after.bad | again };
        return this.before(body, { ...ways, why: 'next-command' }, inner);
      }
      const go = some(this.before(body, all(again, 'next-command'), inner));
      const end = some(after);
      const ways = until ? { ok: end, bad: go } : { ok: go, bad: end };
      return this.before(test, { ...ways, why: 'next-command' }, inner);
    };
    let again = 0;
    let start = round(again);
    while (some(start) & ~again) {
      again |= some(start);
      start = round(again);
    }
    return test || plan.once ? start : either(start, all(after.ok));
  }

  private isTop = (plan: Leave, env: Env) => plan.how === 'exit' || !env.back;

  /** What fits when a shell or a function is left here, by the status it is left with. */
  private leaves(plan: Leave, env: Env): Ways {
    const to = plan.how === 'return' && env.back ? env.back : env.exit;
    const { code, number } = plan;
    const isOther =
      this.isTop(plan, env) &&
      env.code !== undefined &&
      number !== undefined &&
      number !== env.code;
    if (code === 'ok') return both(to, OK);
    if (code === 'bad') return isOther ? NONE : both(to, BAD);
    return typeof code === 'string' ? to : both(to, this.statusOf(code));
  }

  /** Bash goes on behind a `return` that stands in no function. */
  private goesOn(plan: Leave, env: Env, after: Ways): number {
    return plan.how === 'return' && !env.back ? after.bad : 0;
  }

  private list(plan: Plan, items: readonly PlanItem[], after: Ways, env: Env): Ways {
    /** What follows each part when it is left out, by the status that stands then. */
    const skips: Ways[] = [];
    let start = after;
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const item = items[i];
      if (!item) continue;
      const { joint } = item;
      const past = skips[i + 1] ?? NONE;
      let next = start;
      if (i < items.length - 1) {
        if (joint === '&&')
          next = { ok: start.ok, bad: past.bad, ...(past.why ? { why: past.why } : {}) };
        else if (joint === '||') next = { ok: past.ok, bad: start.bad, why: 'fallback' };
        else next = { ok: start.ok, bad: start.bad, why: 'next-command' };
      }
      skips[i] = next;
      let own = next;
      if (joint === '&') own = all(next.ok, 'background');
      else if (item.stops) own = { ...next, bad: (this.isStrict ? 0 : next.bad) | env.exit.bad };
      const begun = this.before(item.plan, own, env);
      start = joint === '&' ? all(some(begun)) : begun;
    }
    this.skips.set(plan, skips);
    return start;
  }

  /** Goes from the beginning, and gives what the part can have come to. */
  private through(plan: Plan, arrives: Ways, missed: Missed): Ways {
    const ends = this.goThrough(plan, arrives, missed);
    if (
      plan.work !== undefined &&
      plan.is !== 'step' &&
      some(both(arrives, this.starts.get(plan) ?? NONE))
    )
      this.noteWork(plan.work, { ok: 1, bad: 0 }, missed);
    return ends;
  }

  /** A shell waits only for what it started itself. */
  private alone(run: () => Ways): Ways {
    const outer = this.running;
    this.running = new Set();
    const ends = run();
    for (const work of this.running) this.abandoned.add(work);
    this.running = outer;
    return ends;
  }

  private goThrough(plan: Plan, arrives: Ways, missed: Missed): Ways {
    const after = this.after.get(plan) ?? NONE;
    const env = this.envs.get(plan);
    const here = both(arrives, this.starts.get(plan) ?? NONE);
    const at = some(here);
    this.signs.budget.left -= 1;
    if (!env || !at || this.signs.budget.left < 0) return NONE;
    switch (plan.is) {
      case 'step':
        return this.stepThrough(plan, here, after, missed);
      case 'leave': {
        if (plan.how === 'break' || plan.how === 'continue') {
          this.left.loop |= at;
          return NONE;
        }
        const ways = both(this.leaves(plan, env), plan.code === 'last' ? here : all(at));
        const what = this.isTop(plan, env) ? 'shell' : 'call';
        this.left[what] = either(this.left[what], ways);
        return { ok: 0, bad: at & this.goesOn(plan, env, after) };
      }
      case 'list':
        return this.listThrough(plan, plan.items, here, missed, env);
      case 'not': {
        const { ok, bad } = this.through(plan.body, here, missed);
        return { ok: bad, bad: ok };
      }
      case 'shell':
        return this.within(['shell', 'call', 'loop'], after, () =>
          this.alone(() => this.through(plan.body, here, missed)),
        );
      case 'call':
        return this.within(['call'], after, () => this.through(plan.body, here, missed));
      case 'pipe': {
        let now = here;
        // They run at the same time, so what one changes may come after the next one has begun.
        const lastCheck = plan.parts.findLastIndex((part) =>
          [...stepsIn(part)].some(({ check }) => check !== undefined),
        );
        const beside: OpenWork[] = [];
        for (const [i, part] of plan.parts.entries()) {
          const from = this.done.length;
          const kinds = i < plan.parts.length - 1 ? (['shell', 'call', 'loop'] as const) : [];
          const end = this.within(kinds, all(-1), () =>
            this.alone(() => this.through(part, now, missed)),
          );
          const exits = i < plan.parts.length - 1 ? 0 : some(this.left.shell);
          now =
            plan.anyFails || i < plan.parts.length - 1 ? all(some(end)) : either(end, all(exits));
          if (i < lastCheck) beside.push(...this.done.slice(from));
        }
        for (const work of beside) work.ends = this.tick();
        return both(now, after);
      }
      case 'if': {
        let now = here;
        let out = NONE;
        let past = missed;
        for (const { test, body } of plan.arms) {
          const asked = this.through(test, now, this.isLeft() ? 'inside' : past);
          const isOpen = asked.bad !== 0 || this.isLeft();
          const taken = this.through(body, both(asked, OK), isOpen ? 'inside' : past);
          out = either(out, taken);
          if (asked.ok !== 0) past = 'inside';
          now = both(asked, BAD);
        }
        const rest = plan.other
          ? this.through(plan.other, now, this.isLeft() ? 'inside' : past)
          : { ok: now.bad & after.ok, bad: 0 };
        return either(out, rest);
      }
      case 'case': {
        const past = plan.arms.length > 1 || !plan.all ? 'inside' : missed;
        const ends = plan.arms.map((arm) => this.through(arm, here, past));
        return ends.reduce(either, plan.all ? NONE : { ok: at & after.ok, bad: 0 });
      }
      case 'loop':
        return this.loopThrough(plan, here, after, missed);
    }
  }

  private stepThrough(plan: Step, here: Ways, after: Ways, missed: Missed): Ways {
    const { asks } = plan;
    const at = some(here);
    if (asks) {
      const ways = asks.status === 'last' ? here : both(all(at), this.statusOf(asks.status));
      return both(after, asks.zero ? ways : { ok: ways.bad, bad: ways.ok });
    }
    const prints = this.signs.prints.get(plan);
    let to = at;
    if (prints) {
      const from = this.signs.isLoose ? { ok: upward(here.ok), bad: upward(here.bad) } : here;
      to = (some(both(from, prints)) << 1) | (this.signs.free.has(plan) ? at : 0);
    } else if (plan.tells && this.signs.hears) to = upward(at);
    const ends = both(after, all(to));
    if (plan.waits) {
      for (const work of this.running) work.ends = this.tick();
      this.running.clear();
    }
    const isLate = plan.work !== undefined && this.lates[plan.work];
    if (plan.work !== undefined && !isLate) this.noteWork(plan.work, ends, missed);
    const check = plan.check === undefined ? undefined : this.checks[plan.check];
    if (check) {
      note(check, ends, missed);
      check.why ??= after.why;
      // What it prints comes after the line with which its script begins.
      check.at |= plan.begins && prints ? to : at;
      // In a loop it is the last round that counts, unless this one may be left out.
      if (missed !== 'inside' || check.begins === 0) check.begins = this.tick();
    }
    if (plan.work !== undefined && isLate) this.noteWork(plan.work, ends, missed);
    return ends;
  }

  private noteWork(index: number, ends: Ways, missed: Missed): void {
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

  private loopThrough(plan: LoopPlan, here: Ways, after: Ways, missed: Missed): Ways {
    const { test, body, until, once } = plan;
    let at = some(here);
    let out = test || once ? 0 : at;
    const wasLeft = this.left.loop;
    const wasInLoop = this.isInLoop;
    this.left.loop = 0;
    this.isInLoop = true;
    // The second round shows what a change does to a check of the round before.
    for (let before = 0, round = 0; at & ~before || round < 2; round += 1) {
      before = at;
      let enter = at;
      let isOpen = !test && !once && some(after) !== 0;
      if (test) {
        const asked = this.through(test, all(at), missed);
        enter = until ? asked.bad : asked.ok;
        const end = until ? asked.ok : asked.bad;
        out |= end;
        isOpen = end !== 0;
      }
      const past =
        isOpen && (missed === 'inside' || !wasInLoop) ? 'outside' : isOpen ? 'inside' : missed;
      const end =
        some(this.through(body, all(enter), this.isLeft() ? 'inside' : past)) | this.left.loop;
      out |= end;
      at |= end;
    }
    // What a loop asks, it asks again behind its last round.
    if (test) this.through(test, all(at), missed);
    this.left.loop = wasLeft;
    this.isInLoop = wasInLoop;
    return both(all(out), after);
  }

  private isLeft = () =>
    some(this.left.shell) !== 0 || some(this.left.call) !== 0 || this.left.loop !== 0;

  /** What a shell or a function comes to, also where it is left before its end. */
  private within(
    kinds: ReadonlyArray<'shell' | 'call' | 'loop'>,
    after: Ways,
    run: () => Ways,
  ): Ways {
    const outer = this.left;
    this.left = { ...outer };
    for (const kind of kinds)
      if (kind === 'loop') this.left.loop = 0;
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
    return both(end, after);
  }

  private listThrough(
    plan: Plan,
    items: readonly PlanItem[],
    arrives: Ways,
    missed: Missed,
    env: Env,
  ): Ways {
    const skips = this.skips.get(plan) ?? [];
    let now = arrives;
    for (const [i, item] of items.entries()) {
      const joint = items[i - 1]?.joint;
      // With which status a part is left out, and with which it is reached.
      const past = joint === '&&' ? both(now, BAD) : joint === '||' ? both(now, OK) : NONE;
      const comes = joint === '&&' ? both(now, OK) : joint === '||' ? both(now, BAD) : now;
      const passes = both(past, skips[i] ?? NONE);
      const from = this.done.length;
      const isOpen = some(passes) !== 0 || this.isLeft();
      const out = this.through(item.plan, comes, isOpen ? 'inside' : missed);
      if (item.joint === '&') for (const work of this.done.slice(from)) this.running.add(work);
      if (item.stops) {
        this.left.shell = either(this.left.shell, both(out, both(env.exit, BAD)));
        if (this.isStrict) out.bad = 0;
      }
      now = item.joint === '&' ? { ok: some(out), bad: 0 } : either(out, passes);
    }
    return now;
  }
}

/** Takes in one more way that a check or a work can have gone. */
function note(
  one: { pass: boolean; fail: boolean; skip: boolean },
  ends: Ways,
  missed: Missed,
): void {
  one.pass ||= ends.ok !== 0;
  one.fail ||= ends.bad !== 0;
  one.skip &&= missed !== false;
}

/** All bits up to the highest one. */
function downward(way: number): number {
  let out = way;
  for (let by = 1; by < 32; by *= 2) out |= out >>> by;
  return out;
}

/** All bits from the lowest one on. */
function upward(way: number): number {
  let out = way;
  for (let by = 1; by < 32; by *= 2) out |= out << by;
  return out;
}
