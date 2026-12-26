import { runsNoScript } from './checkTable.ts';
import type { CommandPlan, Plan, Step } from './planCommand.ts';

/*
 * Some lines of a record were printed by the steps of the command themselves: `echo done`,
 * `echo "exit $?"`, the header under which npm begins a script. They cut the record into pieces, and
 * a walk through the command has to come past them in their order. This file says where a run can
 * stand between them, and which step can have printed which.
 */

declare const places: unique symbol;
/**
 * A set of places in the record. Place 0 stands before the first of these lines, place 1 behind it,
 * and so on. Each place is one bit, because a loop asks for the same sets again and again. The type
 * keeps them apart from the numbers of lines: only the functions below may put sets together.
 */
export type Places = number & { readonly [places]: true };

export const NOWHERE = 0 as Places;
export const ANYWHERE = -1 as Places;
/** The one place behind so many lines. */
export const behindLines = (lines: number) => (1 << lines) as Places;
export const union = (a: Places, b: Places) => (a | b) as Places;
export const common = (a: Places, b: Places) => (a & b) as Places;
/** Where a run comes to that prints the next line. */
export const overLine = (from: Places) => (from << 1) as Places;
/** Where a run stood that came here by printing a line. */
export const beforeLine = (to: Places) => (to >>> 1) as Places;

/**
 * The first place of a set and all behind it: a step printed any number of lines. `theirs`: the places
 * before lines that it cannot have printed.
 */
export function onward(from: Places, theirs = NOWHERE): Places {
  let out: number = from;
  let open = ~(theirs << 1);
  for (let by = 1; by < 32; by *= 2) {
    out |= open & (out << by);
    open &= open << by;
  }
  return out as Places;
}

/** The last place of a set and all before it. */
export function backward(to: Places, theirs = NOWHERE): Places {
  let out: number = to;
  let open = ~theirs;
  for (let by = 1; by < 32; by *= 2) {
    out |= open & (out >>> by);
    open &= open >>> by;
  }
  return out as Places;
}

/** Places, by the status with which a run stands there: whether the step before it ended well. */
export interface Fits {
  ok: Places;
  bad: Places;
  /** The status of what stands here is lost behind it, by this. */
  why?: Hider | undefined;
  /** The number of a bad status, where the end of the command or a printed number tells it. */
  code?: number | undefined;
}

/** What keeps the status of a check from being the end of its command. */
export type Hider = 'pipe' | 'fallback' | 'next-command' | 'background' | 'negation';

export const NONE: Fits = { ok: NOWHERE, bad: NOWHERE };
export const OK: Fits = { ok: ANYWHERE, bad: NOWHERE };
export const BAD: Fits = { ok: NOWHERE, bad: ANYWHERE };
/** The places of both, whatever the status is. */
export const some = ({ ok, bad }: Fits) => union(ok, bad);
/** The places that stand in both. The rest is that of the first. */
export const both = (a: Fits, b: Fits): Fits => ({
  ok: common(a.ok, b.ok),
  bad: common(a.bad, b.bad),
  why: a.why,
  code: a.code ?? b.code,
});
export const either = (a: Fits, b: Fits): Fits => ({
  ok: union(a.ok, b.ok),
  bad: union(a.bad, b.bad),
  code: a.code === b.code ? a.code : undefined,
});
/** The same places with either status. */
export const all = (at: Places, why?: Hider): Fits => ({ ok: at, bad: at, why });

/**
 * How far the lines are believed. Order: each stands where the steps put it. Words: another program
 * may have printed the same line, so only that a line is there counts. None: the end alone counts.
 */
export type Trust = 'order' | 'words' | 'none';

/** What a check said about itself. */
export interface Said {
  /** How it ended. */
  end?: 'ok' | 'bad' | undefined;
  /** Where in the output it said so. */
  line?: number | undefined;
}

/** What the lines say about the steps. */
export interface Signs {
  /** Steps that ended well, because they would have complained of a failure. */
  well: Set<Plan>;
  /**
   * Before which of the lines a step can have stood that it printed, by the status that it found. A
   * step that is not in here prints none of them.
   */
  prints: Map<Plan, Fits>;
  /** Steps whose line may be missing, because a program cuts the output. */
  free: Set<Plan>;
  /** The status that a step found and kept, or had, where a printed number tells it. */
  statuses: Map<number, Fits>;
  /** How checks ended by their own words. */
  ends: ReadonlyMap<number, 'ok' | 'bad'>;
  /** The numbers of these lines in the output. */
  lines: number[];
  /** The places before results of checks. No program between them printed one. */
  results: Places;
  trust: Trust;
}

export const noSigns = (trust: Trust): Signs => ({
  well: new Set(),
  prints: new Map(),
  free: new Set(),
  statuses: new Map(),
  ends: new Map(),
  lines: [],
  results: NOWHERE,
  trust,
});

/** With more of these lines, or of steps that print one, the end alone counts. */
const MAX_LINES = 30;
const MAX_FORMS = 100;

/** A program or the shell complains: `cp: x: No such file`, `(eval):cd:1: no such file`. */
const COMPLAINT = /^(?:(?:\(eval\)|\S*(?:zsh|bash|sh)):(?: line)? ?(?:\d+: )?)?(\w+)(?::\d+)?: /;
const BY_GIT = /^(?:fatal|error|usage): /;

/** Which steps can have printed a line, and the status that stands in it. */
interface Printer {
  steps: readonly Step[];
  number?: number;
}

export function readSigns(
  plan: CommandPlan,
  steps: readonly Step[],
  { lines, complete }: { lines: readonly string[]; complete: boolean },
  trust: Trust,
  said: ReadonlyMap<number, Said>,
): Signs {
  const signs = noSigns(trust);
  signs.ends = new Map([...said].flatMap(([index, { end }]) => (end ? [[index, end]] : [])));
  if (trust === 'none') return signs;
  const nothing = () => readSigns(plan, steps, { lines, complete }, 'none', said);
  if (complete) signs.well = withoutComplaint(plan, steps, lines);
  /** For each line that a step printed, by its number. */
  const printed = new Map<number, Printer[]>();
  const add = (at: number, printer: Printer) =>
    printed.set(at, [...(printed.get(at) ?? []), printer]);

  const forms = Map.groupBy(
    steps.filter(({ says }) => says),
    ({ says }) => says?.line ?? '',
  );
  if (forms.size > MAX_FORMS) return nothing();
  const texts = lines.map((line) => line.trimEnd());
  const printers = [...forms].map(([form, group]) => ({ group, found: endsWith(form, texts) }));
  /** Lines that one of the steps prints as they are. */
  const whole = new Set(
    printers.flatMap(({ found }) => found.filter(({ isWhole }) => isWhole).map(({ at }) => at)),
  );
  const closing = complete ? closingSteps(plan.body, steps) : new Set<Step>();
  const theirs = new Set(
    printers.flatMap(({ group, found }) =>
      group.some((step) => closing.has(step)) ? found.map(({ at }) => at) : [],
    ),
  );
  const lastOfOthers = texts.findLastIndex(
    (text, at) => /\S/.test(text) && !theirs.has(at) && !BY_CLAUDE_CODE.test(text),
  );
  const always = alwaysRun(plan.body);
  for (const { group, found: all } of printers) {
    const isClosing = group.every((step) => closing.has(step));
    const found = isClosing ? all.filter(({ at }) => at > lastOfOthers) : all;
    // Printed behind other words, or by a step behind the shell, a line says nothing.
    const isOpen = found.some(({ at }) => !whole.has(at) && !A_RULE.test(texts[at] ?? ''));
    if (group.some(({ says }) => says?.behind) || isOpen) continue;
    for (const step of group) {
      signs.prints.set(step, NONE);
      // Where another program printed the same words, nothing follows from them. But a last step that
      // runs in any case prints the last line.
      const isDoubted = found.length < all.length && !always.has(step);
      if (!complete || step.says?.shown !== 'all' || isDoubted) signs.free.add(step);
    }
    for (const { at, isWhole, number } of found)
      if (isWhole) add(at, { steps: group, ...(number ? { number: Number(number) } : {}) });
  }

  if (complete)
    for (const { step, at } of headersOf(steps, lines, always)) {
      if (at !== undefined && printed.has(at)) continue;
      signs.prints.set(step, NONE);
      if (at !== undefined) add(at, { steps: [step] });
    }

  // A check that printed a result ran.
  const results = new Set<number>();
  if (trust === 'order') {
    const byCheck = new Map(steps.map((step) => [step.check, step]));
    for (const [index, { line }] of said) {
      const step = byCheck.get(index);
      const { again, elsewhere } = plan.checks[index] ?? {};
      if (line === undefined || !step || again || elsewhere) continue;
      if (signs.prints.has(step)) continue;
      signs.prints.set(step, NONE);
      printed.set(line, [{ steps: [step] }]);
      results.add(line);
    }
  }

  signs.lines = [...printed.keys()].sort((a, b) => a - b);
  if (signs.lines.length > MAX_LINES) return nothing();
  /** Adds one more way to those that are known. */
  const addTo = <K>(known: Map<K, Fits>, key: K, fits: Fits) => {
    const before = known.get(key);
    known.set(key, before && some(before) ? either(before, fits) : fits);
  };
  for (const [index, at] of signs.lines.entries()) {
    const here = behindLines(index);
    if (results.has(at)) signs.results = union(signs.results, here);
    for (const { steps: group, number } of printed.get(at) ?? []) {
      for (const step of group) {
        const status = step.says?.status;
        const kept = typeof status === 'object' ? ('of' in status ? status.of : status.kept) : -1;
        const shown =
          number === undefined ? undefined : number === 0 ? OK : { ...BAD, code: number };
        addTo(signs.prints, step, status === 'last' && shown ? both(all(here), shown) : all(here));
        // One step with these words, or the same number each time.
        if (kept >= 0 && shown) addTo(signs.statuses, kept, shown);
      }
    }
  }
  return signs;
}

/** Claude Code adds it below an output. */
const BY_CLAUDE_CODE = /^Shell cwd was reset to /;

/**
 * The steps at the end of a command that only print a line. What they print stands below all that
 * the others printed.
 */
function closingSteps(plan: Plan, steps: readonly Step[]): ReadonlySet<Step> {
  if (hasBeside(plan)) return new Set();
  const out = new Set(steps.slice(steps.findLastIndex(({ says }) => !says) + 1));
  for (const loop of loopsIn(plan)) {
    const inside = [...stepsIn(loop)];
    if (!inside.every((step) => out.has(step))) for (const step of inside) out.delete(step);
  }
  return out;
}

const hasBeside = (plan: Plan): boolean =>
  (plan.is === 'list' && plan.items.some(({ joint }) => joint === '&')) ||
  partsOf(plan).some(hasBeside);

/** A rule under a table, as `-----`. Its end looks like the words of `echo ---`. */
const A_RULE = /^(.)\1*$/;

/**
 * The lines that end with what a step prints. `form` is how the plan writes that, with `.*?` for words
 * that nobody knows. Each part between them is looked for once, from the left: tried in every way, a
 * long line with many of them would take for ever.
 */
function endsWith(
  form: string,
  lines: readonly string[],
): Array<{ at: number; isWhole: boolean; number?: string | undefined }> {
  const parts = form.split('.*?');
  const forms = parts.map((part, i) => new RegExp(i < parts.length - 1 ? part : `${part}$`, 'g'));
  return lines.flatMap((line, at) => {
    let begin: number | undefined;
    let number: string | undefined;
    let from = 0;
    for (const part of forms) {
      part.lastIndex = from;
      const found = part.exec(line);
      if (!found) return [];
      begin ??= found.index;
      number ??= found[1];
      from = part.lastIndex;
    }
    return { at, isWhole: begin === 0, number };
  });
}

/** Steps that did not fail: their program says so when it does, and nobody complains. */
function withoutComplaint(
  { explained }: CommandPlan,
  steps: readonly Step[],
  lines: readonly string[],
): Set<Plan> {
  const complaints = new Set(lines.map((line) => COMPLAINT.exec(line)?.[1]));
  if (lines.some((line) => BY_GIT.test(line))) complaints.add('git');
  for (const program of explained ?? []) complaints.delete(program);
  return new Set(steps.filter(({ loud, ends }) => loud && ends !== 'bad' && !complaints.has(loud)));
}

/**
 * Steps that run a script under a header of their package manager, with the line where it stands. One
 * whose header is not there never began, unless none has one or the script was not found. Where it is
 * not sure whose line it is, `isOwn` in whoseResult.ts still takes it for a sign.
 */
function headersOf(
  steps: readonly Step[],
  lines: readonly string[],
  always: ReadonlySet<Step>,
): Array<{ step: Step; at?: number }> {
  const named = steps.flatMap((step) => (step.begins ? { step, begins: step.begins } : []));
  if (named.length > MAX_LINES) return [];
  const scripts = named.map(({ step, begins }) => {
    const form = new RegExp(`^${begins.line}\\s*$`);
    return { step, found: lines.flatMap((line, at) => (form.test(line) ? [at] : [])) };
  });
  if (scripts.every(({ found }) => found.length === 0)) return [];
  const isMissing = lines.some((line) => /missing script/i.test(line));
  return scripts.flatMap(({ step, found: [at, another] }) => {
    if (at === undefined) return isMissing ? [] : { step };
    // Of a step that ran for sure, the only line is its own. Otherwise what ran before it can have
    // printed the same line, unless it runs no script.
    const isIts =
      always.has(step) || step.begins?.behind?.every((form) => ranNoScript(form, lines));
    return isIts && another === undefined ? { step, at } : [];
  });
}

/** The steps that run whatever became of those before them. */
function alwaysRun(plan: Plan, found: Set<Step> = new Set()): ReadonlySet<Step> {
  if (plan.is === 'step') found.add(plan);
  else if (plan.is === 'pipe') for (const part of plan.parts) alwaysRun(part, found);
  else if (plan.is === 'shell' || plan.is === 'not') alwaysRun(plan.body, found);
  if (plan.is !== 'list') return found;
  let isSure = true;
  for (const { plan: part, joint, stops } of plan.items) {
    if (isSure) alwaysRun(part, found);
    if (stops || mayLeave(part)) break;
    isSure = joint === ';' || joint === '&';
  }
  return found;
}

const mayLeave = (plan: Plan): boolean => plan.is === 'leave' || partsOf(plan).some(mayLeave);

/** Whether a script ran once, by its header, and its text below that runs no other script. */
function ranNoScript(form: string, lines: readonly string[]): boolean {
  const begins = new RegExp(`^${form}\\s*$`);
  const at = lines.findIndex((line) => begins.test(line));
  const isOnce =
    at >= 0 &&
    !lines.some((line, i) => (i > at && begins.test(line)) || /^> \S+@[^\s@]+ post/.test(line));
  const text = lines[at + 1] ?? '';
  return isOnce && text.startsWith('> ') && runsNoScript(text.slice(2));
}

/** All steps of a plan, in their order. */
export function* stepsIn(plan: Plan): Generator<Step> {
  if (plan.is === 'step') yield plan;
  else for (const part of partsOf(plan)) yield* stepsIn(part);
}

/** The loops of a plan that stand in no other loop. */
export function* loopsIn(plan: Plan): Generator<Plan> {
  if (plan.is === 'loop') yield plan;
  else for (const part of partsOf(plan)) yield* loopsIn(part);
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
