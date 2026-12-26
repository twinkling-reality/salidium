import { Impossible, isPossible, standing } from './folderModel.ts';
import {
  ANSWERS,
  apply,
  bring,
  CHECKS,
  type CheckName,
  commit,
  copy,
  type End,
  edit,
  editInVain,
  type FileName,
  goTo,
  keep,
  looksAt,
  make,
  numbers,
  type Part,
  type Place,
  type Program,
  plan,
  pop,
  print,
  push,
  remove,
  removeWhen,
  restore,
  run,
  type Session,
  type Step,
  say,
  script,
  sed,
  serve,
  stash,
  theirs,
  together,
  turn,
  type Unfinished,
  undo,
} from './session.ts';

/**
 * One session from a seed: one to four turns with a few pieces of work each. A piece is what an agent
 * does in a row, for example putting its change aside, running the tests and taking it back. The
 * model of the folder is played along, so a step that cannot follow the others is left out.
 */
export function madeUp(seed: number): Session {
  const next = numbers(seed);
  const chance = (part: number) => next() < part;
  const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)] as T;
  const program = pick<Program>(['claude-code', 'claude-code', 'codex', 'opencode']);
  /** Only its record names a helper, and a command that the person did not allow. */
  const isClaude = program === 'claude-code';
  const made: Session = {
    program,
    lists: isClaude && chance(0.6),
    watched: chance(0.5),
    ahead: chance(0.25),
    end: pick([
      ...(['idle', 'idle', 'idle', 'idle'] as const),
      ...(['ended', 'working', 'failed', 'stopped', 'silent'] as const),
      // No record of OpenCode says that it waits for the person.
      ...(program === 'opencode' ? [] : (['waiting', 'asks', 'left'] as const)),
    ]),
    steps: [],
  };
  const grow = (...steps: Step[]) => {
    const longer = [...made.steps, ...steps];
    if (isPossible({ ...made, steps: longer })) made.steps = longer;
  };

  const code = () => pick<FileName>(['pay', 'pay', 'cart', 'rate', 'ship', 'test']);
  const any = () => (chance(0.7) ? code() : pick<FileName>(['readme', 'guide', 'lib', 'notes']));
  const results = new Map<string, boolean>();
  /** The same check on the same bytes always ends the same way. */
  const passes = (
    name: CheckName,
    before: readonly Part[],
    place: Place | undefined,
    odds: number,
  ) => {
    const steps = before.length > 0 ? [...made.steps, together(...before)] : made.steps;
    const files = [...standing({ ...made, steps }, place)];
    const seen = JSON.stringify([name, files.filter(([path]) => looksAt(CHECKS[name], path))]);
    const isGood = results.get(seen) ?? chance(odds);
    results.set(seen, isGood);
    return isGood;
  };
  const check = (
    name: CheckName,
    {
      before = [],
      place,
      odds = 0.65,
    }: { before?: readonly Part[]; place?: Place; odds?: number } = {},
  ): Part => {
    const isGood = passes(name, before, place, odds);
    const isUsual = chance(0.8) || CHECKS[name].scope === 'unknown';
    const isAlone = before.length === 0 && !place;
    const { kind } = CHECKS[name];
    const end: End | Unfinished = isUsual
      ? isGood
        ? 'pass'
        : 'fail'
      : pick<End | Unfinished>([
          isGood ? 'hiddenPass' : 'hiddenFail',
          isGood ? 'odd' : 'absent',
          ...(kind === 'test' ? ['empty' as const] : []),
          ...(isAlone ? (['timeout', 'stopped', 'open'] as const) : []),
          ...(isAlone && isGood && kind === 'test' ? (['hung'] as const) : []),
          ...(isAlone && isClaude ? (['refused'] as const) : []),
        ]);
    return run(name, end, {
      ...(place ? { in: place } : {}),
      ...(isAlone && end !== 'refused' && chance(0.08)
        ? { during: code(), ...(chance(0.4) ? { whose: 'theirs' as const } : {}) }
        : {}),
      ...(isAlone && isClaude && chance(0.05) ? { by: 'helper' as const } : {}),
    });
  };
  const name = () =>
    chance(0.5)
      ? 'test'
      : pick<CheckName>([
          'testA',
          'testB',
          'part',
          'part',
          'types',
          'types',
          'strict',
          'lint',
          'build',
          'script',
        ]);
  /** One that can stand in the middle of a command, because it stays in the folder of the project. */
  const simple = () => pick<CheckName>(['test', 'test', 'part', 'types', 'build']);
  /** Several steps in one command or one after the other, with a check among them. */
  const around = (
    before: readonly Part[],
    after: readonly Part[],
    checked = simple(),
    odds?: number,
  ) => {
    if (chance(0.5)) grow(together(...before, check(checked, { before, odds }), ...after));
    else {
      for (const one of before) grow(one);
      grow(check(checked, { odds }));
      for (const one of after) grow(one);
    }
  };

  /** Several checks in one command. When all throw their output away, nobody knows which failed. */
  const chain = () => {
    const names: CheckName[] = [];
    const most = pick([2, 2, 3]);
    while (names.length < most) {
      const one = pick<CheckName>(['test', 'testA', 'testB', 'part', 'types', 'lint', 'build']);
      if (!names.includes(one)) names.push(one);
    }
    const isHidden = chance(0.5);
    const [first, ...and] = names.map((run) => {
      const isGood = passes(run, [], undefined, 0.75);
      const end: End = isHidden ? (isGood ? 'hiddenPass' : 'hiddenFail') : isGood ? 'pass' : 'fail';
      return { run, end };
    });
    if (first) grow(run(first.run, first.end, { and }));
  };

  const work = () => {
    for (let left = pick([1, 1, 2, 3]); left > 0; left -= 1) {
      const file = any();
      const by = isClaude && chance(0.15) ? 'helper' : undefined;
      const hit = chance(0.3) ? 'unseen' : chance(0.15) ? 'fresh' : code();
      grow(
        pick<() => Step>([
          () => edit(file, by),
          () => edit(file, by),
          () => (chance(0.8) ? edit(file, by) : editInVain(file)),
          () => make('fresh'),
          () => remove(chance(0.6) ? 'fresh' : code()),
          () => sed(code(), chance(0.7)),
          () => script(chance(0.6) ? hit : undefined),
        ])(),
      );
    }
  };
  /** Something is broken on purpose, to see whether a check notices, and then it is as before. */
  const trial = () => {
    const file = code();
    const [before, after] = pick<() => [Part[], Part[]]>([
      () => [[sed(file)], [undo(file)]],
      () => [[sed(file)], [restore(file)]],
      () => [[keep(file), sed(file)], [bring(file)]],
      () => [[keep(file), sed(file)], [bring(file)]],
      () => [[script(file)], [restore(file)]],
    ])();
    // A command that also changes something for good has a list, and the file is not in it.
    if (chance(0.3)) after.push(sed(code()));
    if (chance(0.25)) {
      grow(edit(file));
      grow(check(simple(), { odds: 0.2 }));
      grow(undo(file));
    } else around(before, after, simple(), 0.2);
  };
  /** It wants to know whether a check fails without its change too. */
  const putAside = () => {
    if (chance(0.7)) grow(edit(code()));
    const checked = simple();
    if (chance(0.6)) grow(check(checked, { odds: 0.4 }));
    around(
      [stash(pick([undefined, undefined, 'new', code()]))],
      chance(0.9) ? [chance(0.9) ? pop : apply] : [],
      checked,
    );
  };
  const elsewhere = () => {
    const checked = simple();
    if (chance(0.4)) grow(check(checked));
    around([goTo(pick(['next', 'before']))], chance(0.9) ? [goTo('main')] : [], checked);
  };
  const inCopy = () => {
    const place = pick<Place>(['copy', 'tree']);
    const before = copy(place, chance(0.4) ? code() : undefined);
    grow(before);
    grow(check(simple(), { place }));
  };
  const save = () => {
    if (chance(0.25)) {
      grow(edit('lib'));
      grow(commit('other'));
    } else if (chance(0.15)) grow(goTo('later'));
    else {
      const taken = commit(pick(['tracked', 'tracked', 'all', code()]));
      if (chance(0.25)) grow(together(taken, push(chance(0.3) ? 'piped' : undefined)));
      else grow(taken);
    }
  };

  /** Much more is printed than what a check says. */
  const printMore = () => around(chance(0.4) ? [print] : [], [print]);

  const pieces = [
    ...Array(6).fill(work),
    ...Array(5).fill(() => grow(check(name()))),
    chain,
    trial,
    trial,
    putAside,
    putAside,
    elsewhere,
    inCopy,
    printMore,
    save,
    save,
    () => grow(push(pick([undefined, undefined, 'piped', 'dry']))),
    () => grow(theirs(code())),
    () => grow(serve),
    () => grow(say(pick(ANSWERS).text)),
    () => grow(pick([plan(0, 1), plan(1, 1), plan(1, 2), plan(2, 5)])),
  ] as (() => void)[];
  const turns = pick([1, 1, 2, 2, 3, 4]);
  for (let i = 0; i < turns; i += 1) {
    if (i > 0) grow(turn);
    for (let left = pick([1, 2, 2, 3, 3, 4]); left > 0; left -= 1) {
      try {
        pick(pieces)();
      } catch (error) {
        // The first steps of the piece do not work here. What was taken before them stays.
        if (!(error instanceof Impossible)) throw error;
      }
    }
  }
  // Drawn last, so that every other choice of a seed stays as it was.
  if (made.end === 'working' && chance(0.4)) made.end = 'paused';
  // One command deletes a file and lets Git take a change back.
  if (chance(0.05)) {
    if (chance(0.6)) grow(make('fresh'));
    grow(together(remove(chance(0.6) ? 'fresh' : code()), chance(0.6) ? stash() : restore(code())));
  }
  // Nobody knows whether the file is there after this, but a list says it of a new one. In a longer
  // session it would hide what that shows.
  if (made.steps.length < 3 && chance(0.7)) {
    const file = pick<FileName>(['pay', 'cart', 'rate', 'ship', made.lists ? 'pay' : 'fresh']);
    if (chance(0.6)) grow(file === 'fresh' ? make(file) : sed(file));
    grow(removeWhen(chance(0.6) ? 'there' : 'not there', file));
    if (chance(0.3)) grow(chance(0.5) ? stash() : script());
  }
  return made;
}

/** A step without one of its parts, or without what it need not have. */
function simpler(step: Step): Step[] {
  if (step.do === 'together')
    return step.steps.map((_, at) => {
      const left = step.steps.filter((_, i) => i !== at);
      return left.length === 1 ? (left[0] as Part) : together(...left);
    });
  if (step.do === 'check') {
    const { by, during, whose, and, ...plain } = step;
    if (!by && !during && !and) return [];
    const chains = (and ?? []).map((_, at) => and?.filter((_, i) => i !== at));
    return [plain, ...chains.flatMap((left) => (left?.length ? [{ ...step, and: left }] : []))];
  }
  if (step.do !== 'edit' || !step.by) return [];
  const { by, ...plain } = step;
  return [plain];
}

const PLAIN: readonly Partial<Session>[] = [
  { end: 'idle' },
  { program: 'claude-code' },
  { lists: false },
  { watched: false },
  { ahead: false },
];

/** The smallest session that still shows something, found by leaving out one thing after another. */
export function smallest(session: Session, shows: (session: Session) => boolean): Session {
  let least = session;
  const isTaken = (part: Partial<Session>) => {
    const smaller = { ...least, ...part };
    if (!isPossible(smaller) || !shows(smaller)) return false;
    least = smaller;
    return true;
  };
  for (let before: Session | undefined; before !== least; ) {
    before = least;
    // From the end, so that the places of the steps that are still to come stay as they are.
    for (let at = least.steps.length - 1; at >= 0; at -= 1) {
      const step = least.steps[at] as Step;
      [[], ...simpler(step).map((one) => [one])].some((instead) =>
        isTaken({ steps: least.steps.toSpliced(at, 1, ...instead) }),
      );
    }
    for (const part of PLAIN)
      if (Object.entries(part).some(([key, plain]) => least[key as keyof Session] !== plain))
        isTaken(part);
  }
  return least;
}
