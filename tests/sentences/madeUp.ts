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
  push,
  remove,
  restore,
  run,
  type Session,
  type Step,
  say,
  script,
  sed,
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
    end: pick(['ended', 'idle', 'idle', 'idle', 'idle', 'working', 'waiting', 'asks', 'failed']),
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
      ...(isAlone && chance(0.06) ? { during: code() } : {}),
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
  const around = (before: readonly Part[], after: readonly Part[], odds?: number) => {
    const checked = simple();
    if (chance(0.5)) grow(together(...before, check(checked, { before, odds }), ...after));
    else {
      for (const one of before) grow(one);
      grow(check(checked, { odds }));
      for (const one of after) grow(one);
    }
  };

  const work = () => {
    for (let left = pick([1, 1, 2, 3]); left > 0; left -= 1) {
      const file = any();
      const by = isClaude && chance(0.15) ? 'helper' : undefined;
      const hit = chance(0.3) ? 'unseen' : code();
      grow(
        pick<() => Step>([
          () => edit(file, by),
          () => edit(file, by),
          () => edit(file, by),
          () => make('fresh'),
          () => remove('fresh'),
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
      () => [[script(file)], [restore(file)]],
    ])();
    if (chance(0.4)) {
      grow(edit(file));
      grow(check(simple(), { odds: 0.2 }));
      grow(undo(file));
    } else around(before, after, 0.2);
  };
  const putAside = () => {
    if (chance(0.7)) grow(edit(code()));
    if (chance(0.5)) grow(check(simple()));
    around(
      [stash(pick([undefined, undefined, 'new', code()]))],
      chance(0.9) ? [chance(0.9) ? pop : apply] : [],
    );
  };
  const elsewhere = () =>
    around([goTo(pick(['next', 'before']))], chance(0.9) ? [goTo('main')] : []);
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

  const pieces = [
    ...Array(6).fill(work),
    ...Array(5).fill(() => grow(check(name()))),
    trial,
    trial,
    putAside,
    putAside,
    elsewhere,
    inCopy,
    save,
    save,
    () => grow(push(pick([undefined, undefined, 'piped', 'dry']))),
    () => grow(theirs(code())),
    () => grow(say(pick(ANSWERS).text)),
    () => grow(plan(pick([0, 1, 2]), pick([2, 5]))),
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
  return made;
}
