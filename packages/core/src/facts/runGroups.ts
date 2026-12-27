import type { After, Facts, Run, SessionPage } from '@salidium/protocol';
import type { Say, Sentence } from './words.ts';

// The runs of a page in the order in which they stand there. What is true of several of them is said
// once.

/** So many groups stand on the page, and each further one in which a check failed. */
const GROUPS = 3;

/** Runs that are said in the same way, one below the other. */
export interface RunSet {
  runs: Run[];
  /** What limits all of them, once below the last one. */
  notes: Sentence[];
  /** They passed, and nothing else is to be said of any. So many of them can stand behind a press. */
  quiet: boolean;
}

/** Runs with the same later changes. */
export interface RunGroup {
  runs: Run[];
  sets: RunSet[];
  /** Without what came after all that are shown. */
  after: After;
  /** What its lines name, when that is not simply the run right above them. */
  since?: Sentence;
}

export interface RunGroups {
  shown: RunGroup[];
  /** These stand behind a press, each with all that came after it. */
  rest: RunGroup[];
  /** What is true of all that are shown, when they are several groups. It stands below the last. */
  all?: Pick<RunGroup, 'runs' | 'after' | 'since'> & { notes: Sentence[] };
}

type Group = Pick<RunGroup, 'runs' | 'after'>;

const NOTHING: After = { changed: [], perhaps: [], wrote: [], others: [], pauses: 0 };

/** Whether anything that came later stands there. */
export const cameLater = ({ changed, perhaps, shared = [], wrote, others }: After): boolean =>
  [changed, perhaps, shared, wrote, others].some((list) => list.length > 0);

/** Whether a check perhaps never was one that ran. Then nothing stands as changed after it. */
export const gotNoTurn = ({ why, counts }: Pick<Run, 'why' | 'counts'>): boolean =>
  !counts && (why === 'not-reached' || why === 'port-in-use' || why === 'maybe-skipped');

/** Runs that share what came after them stand together, as far as no other run stands between them. */
function groupsOf({ runs, after }: Facts): Group[] {
  const out: Array<Group & { at: number }> = [];
  for (const run of runs) {
    const [last, later] = [out.at(-1), after[run.after]];
    if (last?.at === run.after) last.runs.push(run);
    else if (later) out.push({ runs: [run], after: later, at: run.after });
  }
  return out.map(({ runs, after }) => ({ runs, after }));
}

const nameOf = (one: string | { path: string } | { what: string }): string =>
  typeof one === 'string' ? one : 'path' in one ? one.path : one.what;

type Lists = 'perhaps' | 'shared' | 'wrote';

/** What came after all of these groups. A list that is cut is not compared: it can lack the same. */
function sharedBy(groups: readonly Group[]): After {
  // What came after the newest run came after each other one too, and no command ran more often.
  const [newest = NOTHING, ...older] = [...groups]
    .sort((a, b) => ((a.runs[0]?.at ?? '') < (b.runs[0]?.at ?? '') ? 1 : -1))
    .map(({ after }) => after);
  const inAll = <Name extends 'changed' | Lists>(name: Name) => {
    const isCut = [newest, ...older].some(({ more, less }) =>
      name === 'changed' ? more : less?.[name as Lists],
    );
    const others = older.map((after) => new Set((after[name] ?? []).map(nameOf)));
    return ((isCut ? undefined : newest[name]) ?? []).filter((one) =>
      others.every((names) => names.has(nameOf(one))),
    ) as NonNullable<After[Name]>;
  };
  const theirs = ({ others, otherSum, less }: After) =>
    JSON.stringify([others, otherSum, less?.others]);
  const areSame = older.every((after) => theirs(after) === theirs(newest));
  const { others, otherSum, less } = areSame ? newest : NOTHING;
  return {
    ...NOTHING,
    changed: inAll('changed'),
    perhaps: inAll('perhaps'),
    shared: inAll('shared'),
    wrote: inAll('wrote'),
    others,
    ...(otherSum ? { otherSum } : {}),
    ...(less?.others ? { less: { others: less.others } } : {}),
  };
}

/** What came after one group, without what came after all. */
function without(after: After, all: After): After {
  const own = <T extends Parameters<typeof nameOf>[0]>(list: T[] = [], said: T[] = []) => {
    const names = new Set(said.map(nameOf));
    return list.filter((one) => !names.has(nameOf(one)));
  };
  const { otherSum, less, ...rest } = after;
  const { others: _, ...lists } = less ?? {};
  return {
    ...rest,
    changed: own(after.changed, all.changed),
    perhaps: own(after.perhaps, all.perhaps),
    shared: own(after.shared, all.shared),
    wrote: own(after.wrote, all.wrote),
    ...(all.others.length
      ? { others: [], less: lists }
      : { ...(otherSum ? { otherSum } : {}), ...(less ? { less } : {}) }),
  };
}

/**
 * Below the older of two runs "after this run" was read as after the newest. So it is named by its
 * time, where that is not the time of a newer one too.
 */
function sinceOf(say: Say, page: SessionPage, runs: Run[]): Pick<RunGroup, 'since'> {
  const shown = say.shown(page);
  const [first] = runs;
  const isNewer = ({ at, end, why }: Run) =>
    first && at > first.at && (end !== 'unknown' || why === 'tests-only');
  const times = page.facts.runs.filter(isNewer).map(({ at }) => say.moment(at, shown));
  const isOld = times.length > 0 && !times.includes(say.moment(first?.at ?? '', shown));
  const since = say.since(runs, isOld, shown);
  return since ? { since } : {};
}

/** What limits a run that passed, when it can be said of several at once. Else `undefined`. */
function limitsOf(say: Say, page: SessionPage, run: Run): string | undefined {
  if (run.end !== 'passed' || run.again) return undefined;
  const plain = [say.part(run), say.place(run)];
  const notes = say.notes(page, run);
  return notes.every((note) => plain.includes(note)) ? notes.join('\n') : undefined;
}

/** `isSaid`: what limits the runs that passed stands below all groups. */
function setsOf(say: Say, page: SessionPage, runs: readonly Run[], isSaid: boolean): RunSet[] {
  const limits = runs.map((run) => {
    const own = limitsOf(say, page, run);
    return isSaid && own !== undefined ? '' : own;
  });
  const sets = new Map<string | Run, RunSet>();
  for (const [at, run] of runs.entries()) {
    const own = limits[at];
    // What only one run has to say stands at that run.
    const isAlone = own !== '' && limits.indexOf(own) === limits.lastIndexOf(own);
    const name = own === undefined || isAlone ? run : own;
    const set = sets.get(name);
    if (set) set.runs.push(run);
    else sets.set(name, { runs: [run], notes: [], quiet: name === own });
  }
  for (const [name, set] of sets) if (set.quiet && name) set.notes = say.ofAll(set.runs);
  return [...sets.values()];
}

/**
 * The runs of a page as they stand there, for whoever shows or says them. `most`: so many groups are
 * shown, all of them where nothing can stand behind a press.
 */
export function runGroups(say: Say, page: SessionPage, most = GROUPS): RunGroups {
  const groups = groupsOf(page.facts);
  const isShown = ({ runs }: Group, at: number) =>
    at < most || runs.some(({ end }) => end === 'failed');
  const shown = groups.filter(isShown);
  const rest = groups.filter((group, at) => !isShown(group, at));
  const print = (group: Group, isSaid = false): RunGroup => ({
    ...group,
    ...sinceOf(say, page, group.runs),
    sets: setsOf(say, page, group.runs, isSaid),
  });
  if (shown.length < 2) return { shown: shown.map((group) => print(group)), rest: [] };
  const runs = shown.flatMap((group) => group.runs);
  const passed = runs.filter(({ end }) => end === 'passed');
  const [limits, ...others] = passed.map((run) => limitsOf(say, page, run));
  // When they stand in one group, it is said there.
  const isSaid =
    Boolean(limits) &&
    others.every((one) => one === limits) &&
    shown.filter((group) => group.runs.some((run) => passed.includes(run))).length > 1;
  const notes = isSaid ? say.ofAll(passed, passed.length < runs.length) : [];
  const after = sharedBy(shown);
  return {
    shown: shown.map((group) => print({ ...group, after: without(group.after, after) }, isSaid)),
    rest: rest.map((group) => print(group)),
    ...(notes.length || cameLater(after)
      ? { all: { runs, notes, after, ...sinceOf(say, page, runs) } }
      : {}),
  };
}
