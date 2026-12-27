import { basename } from 'node:path/posix';
import type { RunGroup, runGroups, Say } from '../../packages/core/src/facts/index.ts';
import type {
  After,
  ChangedFile,
  FileSum,
  PageTurn,
  PageWay,
  Run,
  SessionPage,
  SessionRow,
  ShortRun,
  WayStep,
} from '../../packages/protocol/src/index.ts';
import { changes, type Files, history, type Played } from './folderModel.ts';
import {
  NOT_KNOWN,
  type PageTruth,
  type Ran,
  type Saved,
  shortName,
  type Way,
} from './pageTruth.ts';
import { DAY, stepOf } from './record.ts';
import { CWD, FILES, OTHER, PLACES, type Step, UNSEEN } from './session.ts';

/*
 * What the rows of `pageRows.ts` ask: whether something that a page says holds, and if not, why. What
 * a page leaves out is judged by the sentences that its reader gets, never by what they are made of.
 */

/** One session as its page shows it, and what is true of it. */
export interface Seen {
  truth: PageTruth;
  page: SessionPage;
  row: SessionRow;
  ways: readonly PageWay[];
  /** The runs as the interface shows them, and as a text does, which has all of them. */
  groups: ReadonlyArray<ReturnType<typeof runGroups>>;
  /** The sentences once more, for a row that has to know what stands beside its own. */
  say: Say;
}
/** Whether a reader is told of a file. */
type IsTold = (path: string) => boolean;

/**
 * `falseGood`: it says that something is well, or leaves out that it is not. `falseBad`: it accuses
 * without a reason. `wrong`: a number or a name that is not so. `tooCareful`: it says that something
 * is not known, and the record shows it. `unread`: no form has these words.
 */
type Group = 'falseGood' | 'falseBad' | 'wrong' | 'tooCareful' | 'unread';
export interface Fault {
  group: Group;
  why: string;
}
export type Verdict = Fault | undefined;
const unless =
  (group: Group) =>
  (holds: boolean, why: string): Verdict =>
    holds ? undefined : { group, why };
export const falseGoodUnless = unless('falseGood');
export const falseBadUnless = unless('falseBad');
export const wrongUnless = unless('wrong');
export const needlessUnless = unless('tooCareful');
export const UNREAD: Fault = { group: 'unread', why: 'no form has these words' };

/* The words of a form. */

/** What a sentence has at the signs of its form. */
export type Said = ReadonlyArray<string | undefined>;
const SIGNS: Record<string, string> = {
  '@N': '(\\d[\\d,]*)',
  '@T': `(?:(?:at|on) )?(?:${DAY}, )?(\\d\\d:\\d\\d)`,
  '@W': '(\\S+?)',
  '@X': '([^\\n]+?)',
  '[': '(?:',
  ']': ')?',
  '{': '(?:',
  '}': ')',
  '<': '(',
  '>': ')',
};
const patterns = new Map<string, RegExp>();
/** `isBegin`: more may follow behind these words. */
export function patternOf(form: string, isBegin = false): RegExp {
  const key = `${isBegin} ${form}`;
  const words = form
    .replace(/[.*+?^$()\\]/g, '\\$&')
    .replace(/@[NTWX]|[[\]{}<>]/g, (sign) => SIGNS[sign] ?? sign);
  const pattern = patterns.get(key) ?? new RegExp(`^${words}${isBegin ? '(?: |$)' : '$'}`);
  patterns.set(key, pattern);
  return pattern;
}
/** What stands between the bracket at this place of a form and its end, one text for each choice. */
function choicesAt(form: string, from: number): string[] {
  const choices = [''];
  let depth = 0;
  for (const sign of form.slice(from + 1)) {
    if (depth === 0 && sign === '>') break;
    if ('<{['.includes(sign)) depth += 1;
    if ('>}]'.includes(sign)) depth -= 1;
    if (depth === 0 && sign === '|') choices.push('');
    else choices[choices.length - 1] += sign;
  }
  return choices;
}
/** The same sentence with each other word that its form allows at a choice, unless it needs a value. */
export function withOtherWords(form: string, text: string): Array<[place: string, text: string]> {
  const said = new RegExp(patternOf(form).source, 'd').exec(text);
  return [...form.matchAll(/@[NTWX]|</g)].flatMap(({ 0: sign, index }, at) => {
    const [from, to] = said?.indices?.[at + 1] ?? [];
    if (sign !== '<' || from === undefined) return [];
    return choicesAt(form, index)
      .filter((words) => !/[@<{[]/.test(words) && words !== text.slice(from, to))
      .map((words) => [`${form} (${words})`, text.slice(0, from) + words + text.slice(to)]);
  });
}
export const number = (text: string | undefined) => Number((text ?? '0').replaceAll(',', ''));
const clockOf = (iso: string) => iso.slice(11, 16);
export const isAt = (clock: string | undefined, iso: string | undefined) =>
  clock === (iso && clockOf(iso));
export const wholePath = (path: string) => (path.startsWith('/') ? path : `${CWD}/${path}`);

/* The result of a run. */

/** What a run looked at, when that is not what the session left behind. */
export const LOOKED: Record<Way, string> = {
  later: 'files that changed after it',
  deleted: 'a file that was deleted after it',
  tried: 'a change that its own command took back',
  undone: 'a change that was taken back',
  restored: 'a change that was taken back',
  aside: 'a change that was put aside for good',
  stash: 'files whose changes were put aside for a while',
  alone: 'a file that was put aside alone for a while',
  commit: 'another commit',
  broken: 'a copy in which a file was changed',
  copy: 'a copy with other files',
  tree: 'a second working tree with other files',
};
/** How a file got its old bytes again. */
const BACK: { readonly [way in Way]?: string } = {
  undone: 'its change was taken back',
  restored: 'Git put it back',
  aside: 'its change was put aside for good',
  stash: 'its change was put aside and came back',
  commit: 'another commit was checked out',
};
export const backBy = (truth: PageTruth, path: string, from?: number) =>
  BACK[truth.wayBack(path, from)] ?? 'nothing changed it';
const BROUGHT: { readonly [step in Step['do']]?: string } = {
  restore: BACK.restored,
  stash: BACK.aside,
  unstash: BACK.stash,
  switch: BACK.commit,
};
/** Of a file that is there: what brought it back after it was deleted. */
export const thereAgain = (truth: PageTruth, path: string) => {
  const by = truth.line.findLast(
    ({ after }, place) => after.files.has(path) && !truth.before(place).files.has(path),
  );
  return `calls a file deleted that is there: ${(by && BROUGHT[by.part.do]) ?? backBy(truth, path)}`;
};

/** What the list of the files says of one: that it is gone, or that it changed. */
const isCalled = ({ page }: Pick<Seen, 'page'>, path: string) => {
  const file = page.files.list.find((one) => wholePath(one.path) === path);
  return file && (file.gone ? 'gone' : 'changed');
};

/** The same command, so that a later run takes the place of an earlier one. */
export const isSame = (one: Ran, other: Ran) =>
  one.name === other.name &&
  one.in === other.in &&
  (one.end === 'empty') === (other.end === 'empty');
/** A later run that answers for this one too: the same command here or in a folder above. */
export const isAnswer = (later: Ran, ran: Ran) => {
  const [own, other] = [ran, later].map(({ check }) => check.command.replace(/^cd \S+ && /, ''));
  return (
    (later.place > ran.place || (later.place === ran.place && later.n > ran.n)) &&
    later.in === ran.in &&
    own === other &&
    (later.end === 'empty') === (ran.end === 'empty') &&
    `${ran.check.folder}/`.startsWith(`${later.check.folder}/`)
  );
};
/** It was ended before its end: at a time limit, or by the person. */
export const isCutOff = (end: string) => /^(?:timeout|hung|stopped)$/.test(end);
export const folderOf = ({ in: place, check }: Ran) =>
  place ? check.folder.replace(CWD, PLACES[place]) : check.folder;

export function resultOf({ truth }: Seen, run: ShortRun, text: string): Verdict {
  const ran = truth.ran(run);
  if (!ran) return falseBadUnless(false, 'gives a result of a check that did not run');
  const isBad = text.includes('failed');
  // Which of several failed stands beside it, and the numbers are of one of them.
  if (run.among && isBad) {
    const isPrinted = truth.runs.some(
      (one) => one.step === ran.step && truth.resultsOf(one).includes(text),
    );
    return (
      falseBadUnless(ran.code !== 0, 'the command did not fail') ??
      wrongUnless(!/\d/.test(text) || isPrinted, 'gives other numbers than were printed')
    );
  }
  if (truth.resultsOf(ran).includes(text)) return undefined;
  if (text === NOT_KNOWN) return needlessUnless(false, 'gives no result, and the record shows one');
  if (isBad && isCutOff(ran.end))
    return falseBadUnless(false, 'says failed of a run that was cut off');
  const shows = truth.shows(ran);
  if (shows === 'nothing')
    return (isBad ? falseBadUnless : falseGoodUnless)(false, 'gives a result that no record shows');
  if (isBad && shows === 'passed') return falseBadUnless(false, 'says failed of a run that passed');
  if (!isBad && shows === 'failed')
    return falseGoodUnless(false, 'says passed of a run that failed');
  return wrongUnless(false, 'gives other numbers than were printed');
}

/** What has to stand beside a result, wherever it is told. `text`: the result and all beside it. */
export function missingIn({ truth }: Seen, run: ShortRun, text: string): Verdict[] {
  const ran = truth.ran(run);
  if (!ran || run.among || truth.resultsOf(ran)[0] === NOT_KNOWN) return [];
  const has = (words: RegExp) => words.test(text);
  return [
    falseGoodUnless(
      ran.check.scope !== 'part' || has(/only a part of|possibly partial/),
      'does not say that only a part of the tests ran',
    ),
    falseGoodUnless(
      folderOf(ran) === CWD || has(/folder/),
      'does not say that it ran in another folder',
    ),
    falseGoodUnless(
      !(ran.end === 'odd' && ran.isLast) || has(/failed|reported an error/),
      'does not say that the command ended with an error',
    ),
    falseGoodUnless(
      ran.end !== 'hung' || has(/may not be the final result/),
      'does not say that the numbers may not be the last ones',
    ),
  ];
}

/* Which runs stand there, and what became of the files. */

/** The runs that these lines are about. One line can stand for several of a command. */
export const listedIn = (truth: PageTruth, runs: readonly ShortRun[]): Ran[] =>
  runs.flatMap((run) => {
    const ran = truth.ran(run);
    const names = [run.check, ...(run.among ?? [])];
    const isAmong = (one: Ran) => one.step === ran?.step && names.includes(shortName(one));
    if (run.among) return truth.runs.filter(isAmong);
    return ran && ran.end !== 'unrun' ? (ran.of ?? [ran]) : [];
  });
/** Whether nobody misses the first one where the second stands. */
export const standsFor = (last: Ran, one: Ran) =>
  last.place >= one.place &&
  (isSame(last, one) ||
    isAnswer(last, one) ||
    // A run of all tests takes the place of one of a part of them too, and of a script in which
    // tests failed. So does a stricter run of the type check.
    (last.in === one.in &&
      (last.name === 'test'
        ? one.name === 'part' || (one.name === 'script' && one.end === 'fail')
        : last.name === 'strict' && one.name === 'types')));
/** How many more a line counts behind a list. Nothing stands there when none is left out. */
export const moreIn = (line: string | undefined) =>
  number(/^and (\S+) more /.exec(line ?? '')?.[1]);
/** Every check of these steps has a run there, or as many as are left out are counted. */
export function allStand(
  { truth, say }: Seen,
  runs: readonly ShortRun[],
  hidden: number,
  isIn: IsIn = () => true,
): Verdict {
  const listed = listedIn(truth, runs);
  const unseen = truth.runs.filter(
    (one) =>
      isIn(one) &&
      truth.shows(one) !== 'nothing' &&
      // One that looked at something else is none of the last runs.
      !truth.mayStandApart(one) &&
      !listed.some((last) => isSame(last, one) || standsFor(last, one)),
  );
  // Among those that are only counted a later one can stand for an earlier one too.
  const left = unseen.filter(
    (one) => !unseen.some((last) => last.place > one.place && standsFor(last, one)),
  );
  const checks = new Set(left.map((one) => `${one.name} ${one.in} ${one.end === 'empty'}`));
  const isFailure = left.some((one) => truth.shows(one) === 'failed');
  return (isFailure ? falseGoodUnless : wrongUnless)(
    checks.size <= moreIn(say.andMore(hidden, 'check')),
    isFailure ? 'leaves out a check that failed' : 'leaves out a check',
  );
}

/** No end of it is recorded. */
export const isOpen = ({ end }: Ran) => end === 'open';
/**
 * Every check without an end is named in one of these lines, by the time at which it began. `isTold`:
 * another word tells of it.
 */
export const areOpenTold = (
  seen: Seen,
  lines: ReadonlyArray<string | undefined>,
  isTold: (ran: Ran) => boolean = () => false,
): Verdict =>
  falseGoodUnless(
    seen.truth.runs
      .filter((ran) => isOpen(ran) && !isTold(ran))
      .every(({ from }) => lines.some((line) => line?.includes(clockOf(from)))),
    'says nothing of a check that has no end',
  );

/**
 * A run that stands there as the last one of its check. `saysLater`: with it stands that this check
 * ran again. `isNamed`: the files that are called changed or deleted after it. A run on a change that
 * is gone misleads nobody who reads there that this file changed since.
 */
export function standing(
  seen: Seen,
  run: ShortRun,
  { saysLater, isNamed }: { saysLater: boolean; isNamed: IsTold },
): Verdict[] {
  const { truth, page } = seen;
  const ran = truth.ran(run);
  if (!ran) return [];
  const [aside, untold] = [truth.asideOf(ran), truth.asideOf(ran, isNamed)];
  const listed = listedIn(truth, page.facts.runs);
  const isListed = (one: Ran) => listed.includes(one);
  /** The last one on the files as they are. */
  const before = truth.runs.findLast(
    (one) =>
      isSame(one, ran) &&
      one.place < ran.place &&
      truth.others(one).size === 0 &&
      truth.shows(one) !== 'nothing',
  );
  const isHidden = aside && before && !isListed(before) && truth.shows(before) !== truth.shows(ran);
  /**
   * A later run of the same check that stands nowhere, and no later one stands there for it. Of one
   * without a result a sentence beside this run can tell as well, and of one without an end
   * `areOpenTold` speaks.
   */
  const isLeftOut = (one: Ran) =>
    truth.shows(one) === 'nothing'
      ? isAnswer(one, ran) &&
        !isOpen(one) &&
        !isListed(one) &&
        !isToldApart(seen, one) &&
        // It is told beside another run, or a newer one with a result stands there.
        !listed.some((last) => isAnswer(last, one) || (last !== ran && isAnswer(one, last)))
      : isSame(one, ran) &&
        one.place > ran.place &&
        !truth.mayStandApart(one) &&
        !listed.some((last) => standsFor(last, one));
  const accuses = { passed: falseGoodUnless, failed: falseBadUnless, nothing: wrongUnless };
  const later = truth.runs.filter((one) => isListed(one) && truth.shows(one) !== 'nothing');
  // One that stands for several is old once each of them ran again.
  const names = [run.check, ...(run.among ?? [])];
  const isOld = run.among
    ? !run.amongStep &&
      !run.amongMore &&
      truth.checks
        .filter((one) => one.step === ran.step && names.includes(shortName(one)))
        .every((its) => later.some((one) => one.step > ran.step && isAnswer(one, its)))
    : later.some((one) => isAnswer(one, ran));
  return [
    accuses[truth.shows(ran)](!isOld, 'stands beside a later run of the same check'),
    untold && accuses[truth.shows(ran)](false, `takes a run on ${LOOKED[untold]} for the last one`),
    isHidden
      ? (truth.shows(before) === 'failed' ? falseGoodUnless : falseBadUnless)(
          false,
          `leaves out a ${truth.shows(before) === 'failed' ? 'failure' : 'pass'} of the files as they are, for a run on ${LOOKED[aside]}`,
        )
      : undefined,
    falseGoodUnless(
      saysLater || !truth.runs.some(isLeftOut),
      'leaves out a later run of the same check',
    ),
  ];
}

/** Files that a run saw with other bytes, and of which nothing is said. */
export function silentOn({ truth }: Seen, run: ShortRun, isTold: IsTold): Verdict[] {
  const ran = truth.ran(run);
  // One in a copy says that it ran in another folder. One in a folder of the project looked at files
  // of the project. One that did not get its turn looked at none.
  if (!ran || ran.in || ran.end === 'unrun') return [];
  return [...truth.others(ran)].flatMap(([path, way]) =>
    (run.end === 'failed' ? falseBadUnless : falseGoodUnless)(
      isTold(path),
      `does not say that the run looked at ${LOOKED[way]}`,
    ),
  );
}
/** A sentence with the files that stand behind it. Without files it can be about any. */
interface Line {
  text: string | undefined;
  files?: readonly string[];
  commands?: readonly string[];
}
/** What stands below some runs about later changes. The first two lines name what surely changed. */
export function linesBelow(
  say: Say,
  page: SessionPage,
  { after, since }: Pick<RunGroup, 'after' | 'since'>,
): Line[] {
  const { changed, more, perhaps, shared = [], wrote, others, otherSum } = after;
  const [gone, left] = [true, false].map((isGone) =>
    changed.filter((one) => !!one.gone === isGone).map(({ path }) => path),
  );
  return [
    { text: say.after(after, since), files: more ? undefined : left },
    { text: say.gone(after, since), files: gone },
    { text: say.shared(shared, true, since), files: shared },
    { text: say.perhaps(perhaps, true, since), files: perhaps },
    { text: say.wrote(wrote, true, since), commands: wrote.map(({ what }) => what) },
    {
      text: say.other(others, say.shown(page), otherSum, since),
      files: others.map(({ path }) => path),
    },
  ];
}
const toldIn =
  (lines: readonly Line[]): IsTold =>
  (path) =>
    lines.some(({ text, files }) => text && (!files || files.map(wholePath).includes(path)));
/**
 * What each reader finds for a run, which stands at the run itself, below it and its neighbours, or
 * once below all runs.
 */
export const saidOf = ({ groups, page, say }: Seen, run: Run) =>
  groups.map(({ shown, rest, all }) => {
    const group = [...shown, ...rest].find(({ runs }) => runs.includes(run));
    const set = group?.sets.find(({ runs }) => runs.includes(run));
    const both = [group, all?.runs.includes(run) ? all : undefined];
    const lines = both.map((one) => (one ? linesBelow(say, page, one) : []));
    return {
      notes: set?.quiet
        ? [...set.notes, ...(both[1] ? (all?.notes ?? []) : [])]
        : say.notes(page, run),
      isTold: toldIn(lines.flat()),
      isNamed: toldIn(lines.flatMap((own) => own.slice(0, 2))),
    };
  });

const NOT_TAKEN = 'says that a file may have been put back, and nothing did that';
/** A file of which a page says that a later command may have put it back, or removed it. */
export function isPutBack({ truth }: Seen, below: string, isRemoved: boolean): Verdict {
  const path = wholePath(below);
  const doubt = truth.doubtOf(path);
  // Only what is new here is gone when it is as before.
  if (doubt && (isRemoved ? !truth.begin.files.has(path) : doubt.since.length > 0))
    return undefined;
  const by = truth.takenBy(path).at(-1);
  if (!by) return needlessUnless(false, NOT_TAKEN);
  // As that command left it. What wrote it again later stands in no record, or it would count.
  const isThere = by.after.files.has(path);
  return isRemoved
    ? falseBadUnless(!isThere, 'says that a file may have been removed, and it is there')
    : falseGoodUnless(isThere, 'says that a file may have been put back, and it is gone');
}

/** A file of which a page says that a later command may have deleted it. */
export const mayBeGone = ({ truth }: Seen, below: string): Verdict =>
  needlessUnless(
    truth.doubtOf(wholePath(below))?.mayGo === true,
    'says that a file may have been deleted, and no command did that on a condition',
  );

/** A file as a page names it: gone, one with words and no code, or one that Git may have put back. */
type Named = Pick<ChangedFile, 'path' | 'kind' | 'gone' | 'lost' | 'mayGo'> & {
  back?: string | true;
};
const isDocument = (path: string) => path === FILES.readme || path === FILES.guide;

/** A file that is called changed or deleted after a run. */
function cameAfter(seen: Seen, ran: Ran, one: Named): Verdict {
  const { truth } = seen;
  const { path: below, kind, gone, back: isBack, lost, mayGo } = one;
  const path = wholePath(below);
  const [was, now] = [truth.before(ran.place), truth.end].map(({ files }) => files.get(path));
  const back = backBy(truth, path, ran.place);
  if (gone && !isBack) return falseBadUnless(now === undefined, thereAgain(truth, path));
  if (!truth.lastChange(path, ran.place))
    return falseBadUnless(false, 'says that a file changed after a run, and it changed before');
  if (mayGo) return mayBeGone(seen, path);
  if (isBack) return isPutBack(seen, path, !!lost);
  if (now === undefined) return wrongUnless(false, `calls a file changed that is gone: ${back}`);
  if (now === was)
    return falseBadUnless(false, `calls a file changed that is as the run saw it: ${back}`);
  return wrongUnless((kind === 'text') === isDocument(path), 'takes code for a document');
}
interface Later {
  after: After;
  since?: string;
}
type IsLater = (one: Later) => boolean;
/** The groups of runs under which a line about what came later stands. */
const groupsWith = ({ groups }: Seen, isIt: IsLater) =>
  groups.flatMap(({ shown, rest, all }) => [...shown, ...rest, ...(all ? [all] : [])]).filter(isIt);
/** The runs that such a line is about. */
export const runsWith = (seen: Seen, isIt: IsLater): Ran[] => {
  const runs = new Set(groupsWith(seen, isIt).flatMap((one) => one.runs));
  return [...runs].flatMap((run) => seen.truth.ran(run) ?? []);
};
/** Whether such a line names them: `this run`, so many of them, or the one by its time. */
export const namesRuns = (seen: Seen, isIt: IsLater, [, n, time]: Said): Verdict =>
  wrongUnless(
    groupsWith(seen, isIt).every(
      ({ runs: [run, ...others] }) =>
        // Without a number or a time it is about the one run right above it.
        number(n ?? '1') === others.length + 1 &&
        (!time || isAt(time, run && seen.truth.ran(run)?.to)),
    ),
    'names other runs than it stands under',
  );
/** A text makes its groups anew, so what they hold is compared. */
export const isLike = (one: unknown, other: unknown) =>
  JSON.stringify(one) === JSON.stringify(other);
/** The same for all runs that a line names. */
export function cameAfterAll(seen: Seen, said: Said, later: Later, files: readonly Named[]) {
  const isIt: IsLater = (one) => isLike(one.after, later.after) && one.since === later.since;
  const verdicts = runsWith(seen, isIt).flatMap((ran) =>
    files.map((one) => cameAfter(seen, ran, one)),
  );
  return [namesRuns(seen, isIt, said), ...verdicts];
}

/** Of a page that does not say `completed` or `with a result`. */
export const NOT_LAST = 'calls a run the last one, and a later one has no result';
/** How a line names the last run of a check, with its folder where the check alone is not enough. */
export const LAST_RUN =
  'the last [<completed> ][<regular> ]{{run|@N runs} of @X|[@N ]@X run[s]}[ <in the folder of the session|in the folder “@X”|in another folder, “@X”|in several folders|in a folder that is not recorded>]';
/** One that looked at other files is no regular one. The page says of each what those were. */
const isToldApart = ({ page, truth }: Seen, ran: Ran) =>
  page.facts.apart.some(({ run }) => truth.ran(run) === ran);
export const NO_FOLDER = 'says that no folder is recorded, and the command names it';
/**
 * The runs that these words may mean: `all` of that check, the `runs` up to the last one, and those
 * that a page may take for this `last` one.
 */
function runsMeant(
  seen: Seen,
  [completed, regular, , check, , begin, where, inside, outside]: Said,
): { all: Ran[]; runs: Ran[]; last: Ran[] } {
  const { truth } = seen;
  const place = Object.values(PLACES).find((one) => basename(one) === outside) ?? outside;
  const folder = place ?? (inside ? `${CWD}/${inside}` : CWD);
  const isAny = !where || /^in (?:several folders|a folder that is not recorded)$/.test(where);
  // Several test runs of one command stand there as one.
  const names = (check ?? `${begin} run`).split(/, | and /);
  const all = truth.runs.filter(
    (ran) => names.includes(shortName(ran)) && (isAny || folderOf(ran) === folder),
  );
  // One that did not start is no run, as long as there is another.
  const own = regular ? all.filter((one) => !isToldApart(seen, one)) : all;
  const begun = own.filter(({ end }) => end !== 'absent');
  const runs = begun.length ? begun : own;
  if (!completed) return { all, runs, last: runs.slice(-1) };
  const results = runs.map((ran) => truth.resultsOf(ran));
  const known = results.findLastIndex((all) => all.some((one) => one !== NOT_KNOWN));
  // Where a result can be read or not, a page may take the run before it for the last one.
  const sure = results.findLastIndex((all) => !all.includes(NOT_KNOWN));
  return { all, runs: runs.slice(0, known + 1), last: runs.slice(Math.max(sure, 0), known + 1) };
}
/** Each command names its folder, so no line has to say that it is not recorded. */
export const knowsFolder = ([, , , , , , where]: Said): Verdict =>
  needlessUnless(!where?.endsWith('not recorded'), NO_FOLDER);
/** Files that are called changed or deleted after the last run of a check. */
export function cameAfterLast(seen: Seen, said: Said, files: readonly Named[]): Verdict[] {
  const { all, last } = runsMeant(seen, said);
  const newest = last.at(-1);
  if (!newest) {
    const [isDone, isThere] = [0, 6].map(
      (at) => runsMeant(seen, said.with(at, undefined)).runs.length > 0,
    );
    const why = isDone
      ? 'calls a run completed that has no result'
      : 'names a run that nobody made';
    return [wrongUnless(false, isThere ? 'names another folder' : why)];
  }
  const isUnknown = seen.truth.resultsOf(newest)[0] === NOT_KNOWN;
  const isNeeded = !said[1] || all.some((one) => isToldApart(seen, one));
  const regular = wrongUnless(isNeeded, 'says regular, and no run looked at other files');
  const came = files.map((one) => {
    const isWritten = ({ place }: Ran) => seen.truth.wroteAfter(wholePath(one.path), place);
    const meant = last.findLast(isWritten);
    return !meant && all.some(isWritten)
      ? wrongUnless(false, isUnknown ? NOT_LAST : 'does not say which of several runs it means')
      : cameAfter(seen, meant ?? newest, one);
  });
  return regular ? [...came, regular] : came;
}

const PATHS: readonly string[] = [...Object.values(FILES), UNSEEN];
/** The files that a row of the list names behind its result, and how many more it counts. */
function namedInRow({ truth }: Seen, [names = '', done, ...said]: Said) {
  // Behind the run stands what may have become of them, and whether of all or only of some.
  const [which, how] = said.slice(-2);
  const isSome = !!which?.includes('some');
  const all = names.split(/, | and /);
  const more = number(/^(\S+) more$/.exec(all.at(-1) ?? '')?.[1]);
  const named = (more ? all.slice(0, -1) : all).map((one) => {
    const name = one.replace('the document ', '');
    const path = PATHS.find((path) => basename(path) === name) ?? name;
    const isGone = done === 'deleted' || (done !== 'changed' && !truth.end.files.has(path));
    const [by, doubt] = [truth.takenBy(path).at(-1), truth.doubtOf(path)];
    const isAway = doubt
      ? doubt.mayGo || !truth.begin.files.has(path)
      : by?.after.files.has(path) === false;
    const isBoth = how === 'put back or removed';
    const isBack =
      !!how && (!isSome || (!!(by || doubt) && (isBoth || isAway === (how === 'removed'))));
    const isLost = isBack && (isBoth ? isAway : how === 'removed');
    const kind = name === one ? 'code' : 'text';
    return {
      ...{ path, kind },
      ...(isGone ? { gone: true } : {}),
      ...(isBack ? { back: true } : {}),
      ...(isLost ? { lost: true } : {}),
      // It was there before, and yet it may be gone.
      ...(isLost && doubt?.mayGo && truth.begin.files.has(path) ? { mayGo: true } : {}),
    } as Named;
  });
  const isNone = isSome && !more && !named.some(({ back }) => back);
  /** Words for two kinds of files need both kinds. */
  const areBoth = (of: readonly Named[], is: (one: Named) => boolean) =>
    more > 0 || (of.some(is) && !of.every(is));
  const taken = named.filter(({ back }) => back);
  const areMixed =
    // One that Git may have put back is there, and a page may have called it deleted.
    (done !== 'changed or deleted' || !!taken.length || areBoth(named, ({ gone }) => !!gone)) &&
    (how !== 'put back or removed' || areBoth(taken, ({ lost }) => !!lost)) &&
    (!isSome || all.length > 1);
  return { named, n: named.length + more, isNone, areMixed };
}
export const filesInRow = (seen: Seen, said: Said): Verdict[] =>
  cameAfterLast(seen, said.slice(2), namedInRow(seen, said).named);
export function lateInRow(seen: Seen, said: Said): Verdict[] {
  const { truth } = seen;
  const { named, n, isNone, areMixed } = namedInRow(seen, said);
  const found = filesInRow(seen, said);
  // One of those that are "changed or deleted" went, and it is there again.
  const wasGone = named.find(
    ({ path, gone, back }) =>
      !gone && !back && truth.written.get(path)?.some(({ after }) => !after.files.has(path)),
  );
  // Or it is gone, and the page has it as changed.
  const isGone = named.find(({ path, gone }) => gone && isCalled(seen, path) === 'changed');
  const from = runsMeant(seen, said.slice(2)).runs.findLast(({ place }) =>
    named.every(({ path }) => truth.wroteAfter(path, place)),
  );
  const { place = 0, step = -1 } = from ?? {};
  const after = [...truth.written.keys()].filter((path) => truth.wroteAfter(path, place));
  /** Those that a record shows as they are now, with other bytes than before. */
  const inRecord = after.filter((path) => {
    const last = truth.written.get(path)?.at(-1)?.step ?? -1;
    return (
      last > step &&
      truth.recorded.get(path)?.includes(last) &&
      [truth.begin, truth.before(place)].every(
        ({ files }) => files.get(path) !== truth.end.files.get(path),
      )
    );
  });
  return [
    ...found,
    knowsFolder(said.slice(2)),
    needlessUnless(!isNone, NOT_TAKEN),
    // About a file that is called something else than it is, its own fault speaks.
    wrongUnless(
      areMixed || isNone || found.some((one) => one),
      wasGone
        ? thereAgain(truth, wasGone.path)
        : isGone
          ? `calls a file changed that is gone: ${backBy(truth, isGone.path, place)}`
          : 'has words for two kinds of files, and all are of one',
    ),
    wrongUnless(n <= after.length, 'counts more files than changed after the run'),
    falseGoodUnless(!from || n >= inRecord.length, 'counts fewer files than changed after the run'),
  ];
}

/* Commands. */

/** Whether the words of a command name a file, by its path or by its name alone. */
export const namesFile = (command: string, path: string) => command.includes(basename(path));
/** What can write files without saying which. */
const MAY_WRITE =
  /^(?:sed|cp|rm|python3|sh|npm run build|git (?:stash|switch|checkout|worktree))\b/;
/** The single steps of all commands that can write files, each with the step of its command. */
export const writersIn = ({ truth }: Seen) =>
  truth.steps.flatMap(({ done: { command = '' } }, step) =>
    command
      .split(/ && |; /)
      .filter((one) => MAY_WRITE.test(one))
      .map((one) => ({ step, command: one })),
  );

/**
 * The scripts that changed a file of which no record says it. Nobody can read that in their words. One
 * whose change a later step of the same command took back has changed nothing, and a list of what the
 * command changed says so.
 */
export const unseenIn = ({ truth }: Seen) =>
  truth.line.filter(({ step, part }, place) => {
    if (part.do !== 'script' || !part.hit) return false;
    const { files: was } = truth.before(place);
    const [is, left] = [truth.line[place]?.after.files, truth.steps[step]?.after.files];
    return changes(was, is ?? new Map()).some(
      ({ path }) => left?.get(path) !== was.get(path) && !truth.recorded.get(path)?.includes(step),
    );
  });

/* What changed. */

type IsIn = (one: { step: number }) => boolean;
/** Whether a command of these steps has a file in its list that another session changed meanwhile. */
export const namesTheirs = (truth: PageTruth, isIn: IsIn): boolean =>
  truth.line.some(({ step, part }) => {
    if (!isIn({ step }) || part.do !== 'check' || !part.whose || !part.during) return false;
    return !!truth.recorded.get(FILES[part.during])?.includes(step);
  });

/** The files that a command names, or that another session changed while one ran. */
const inCommandsOf = (truth: PageTruth, isIn: (one: PageTruth['line'][number]) => boolean) =>
  PATHS.filter((path) =>
    truth.line.some((one) => {
      const { step, part } = one;
      const isOthers = part.do === 'check' && !!part.whose && FILES[part.during ?? 'pay'] === path;
      return isIn(one) && (isOthers || namesFile(truth.steps[step]?.done.command ?? '', path));
    }),
  );

/** The steps that a sum is about: those of one request, or all. */
function rangeOf({ truth, page }: Seen, sum: FileSum) {
  const turn = page.turns.findIndex((one) => one.did.files === sum);
  const isAll = sum === page.files.sum || turn < 0;
  const steps = isAll ? truth.steps.map((_, step) => step) : truth.stepsIn(turn);
  const [from, to] = [truth.steps[steps[0] ?? -1]?.before, truth.steps[steps.at(-1) ?? -1]?.after];
  const isIn: IsIn = ({ step }) => steps.includes(step);
  const written = [...truth.written].filter(([, by]) => by.some(isIn)).map(([path]) => path);
  /** Those that a record names, and with them those that the words of a command name. */
  const known = written.filter((path) => truth.recorded.get(path)?.some((step) => isIn({ step })));
  const named = written.filter((path) =>
    truth.written
      .get(path)
      ?.some((one) => isIn(one) && (one.part.do !== 'script' || known.includes(path))),
  );
  const hasTheirs = namesTheirs(truth, isIn);
  const [was, is] = [(from ?? truth.begin).files, (to ?? truth.end).files];
  const inCommands = inCommandsOf(truth, isIn);
  /** Those that a step made, or deleted. */
  const [made, gone] = [true, false].map((isMade) =>
    written.filter((path) =>
      truth.written
        .get(path)
        ?.some(
          (one) =>
            isIn(one) &&
            one.after.files.has(path) === isMade &&
            truth.before(truth.line.indexOf(one)).files.has(path) !== isMade,
        ),
    ),
  ) as [string[], string[]];
  /** Of the deleted ones those of which the record shows it. */
  const goneInRecord = gone.filter((path) => {
    const last = truth.recorded.get(path)?.findLast((step) => isIn({ step }));
    const left = truth.steps[last ?? -1]?.after.files;
    return was.has(path) && !is.has(path) && !!left && !left.has(path);
  });
  /** Each command that changed it put it back itself, and what differs is of another session. */
  const isByOthers = (path: string) =>
    truth.written.get(path)?.every((one) => {
      const { before, after } = truth.steps[one.step] as Played;
      return !isIn(one) || before.files.get(path) === after.files.get(path);
    });
  /** The request, or the session, left it as it was, and no commit has a change of it. */
  const isAsBefore = (path: string) =>
    (was.get(path) === is.get(path) || isByOthers(path)) &&
    !truth.commits.some(
      ({ step, place, commit: { files, parent } }) =>
        isIn({ step }) &&
        files.get(path) !== parent?.files.get(path) &&
        truth.written.get(path)?.some((one) => isIn(one) && truth.line.indexOf(one) < place),
    );
  /** It was deleted, and is there again out of another commit. */
  const isOver = (path: string) => {
    const last = truth.written.get(path)?.findLast(isIn);
    return !!last && !last.after.files.has(path) && is.has(path);
  };
  const taken = written.filter((path) => truth.takenBy(path, isIn).length > 0);
  /** Those of which nobody knows whether they are there. */
  const doubted = PATHS.flatMap((path) => {
    const doubt = truth.doubtOf(path, isIn);
    return doubt ? [{ ...doubt, isNew: !truth.begin.files.has(path) }] : [];
  });
  const own = { written, known, named, inCommands, made, gone, goneInRecord, taken, doubted };
  return { ...own, isAll, isIn, hasTheirs, isAsBefore, isOver, was, is };
}

/**
 * The numbers of a sum: all files, of them the new and the deleted ones, those that a later command
 * may have put back or removed, and those that it may have deleted, and possibly more.
 */
interface Counted {
  n: number;
  made: number;
  gone: number;
  back: number;
  lost: number;
  mayGo: number;
  more: number;
  isMore: boolean;
}
/** Something beside the number of all files says that there may be more. */
const mayBeMore = ({ page: { files }, say }: Pick<Seen, 'page' | 'say'>) =>
  !!say.maybe(files) ||
  /possibly \S+ (?:(?:or )?more(?: others)?|files?)(?: or more)?$/.test(say.files(files.sum) ?? '');
/** How many files changed. */
export function countOf(seen: Seen, counted: Counted, sum: FileSum): Verdict[] {
  const { n, made, gone, back: putBack, lost, mayGo, more, isMore } = counted;
  const range = rangeOf(seen, sum);
  const { isAll, written, named, hasTheirs, isAsBefore, is } = range;
  const back = range.gone.filter((path) => is.has(path));
  const removed = range.taken.filter((path) => !is.has(path)).length;
  const { doubted, taken } = range;
  const again = doubted.filter(({ isNew, since }) => !isNew && since.length > 0);
  const canBeBack = taken.length - removed + again.length;
  const canBeLost = removed + doubted.filter(({ isNew }) => isNew).length;
  const isHinted = more > 0 || isMore || (sum === seen.page.files.sum && mayBeMore(seen));
  // Of a file that a commit has and that is gone again another sentence tells.
  const isTold = (path: string) =>
    !!seen.say.passed(seen.page.files) && !range.was.has(path) && !is.has(path);
  const [left, leftNamed] = [written, named].map(
    (paths) => paths.filter((path) => !isAsBefore(path) && !isTold(path)).length,
  ) as [number, number];
  return [
    wrongUnless(
      n <= written.length,
      hasTheirs
        ? 'counts a change of another session'
        : 'counts a file that a command named and left as it was',
    ),
    wrongUnless(
      n - putBack - lost <= left || n > written.length,
      isAll
        ? 'counts a file that is as before'
        : 'counts a file for a request that left it as it was',
    ),
    falseGoodUnless(n >= leftNamed || isHinted, 'counts fewer files than were changed'),
    falseGoodUnless(
      n >= left || n < leftNamed || isHinted,
      'does not say that a command may have changed more files',
    ),
    wrongUnless(made <= range.made.length, 'counts more new files than were made'),
    wrongUnless(gone <= range.gone.length, 'counts more deleted files than were deleted'),
    falseBadUnless(
      gone - putBack <= range.gone.length - back.length || gone > range.gone.length,
      // The sum is false because of the one that the page calls deleted, not because of another one.
      thereAgain(seen.truth, back.find((path) => isCalled(seen, path) === 'gone') ?? back[0] ?? ''),
    ),
    needlessUnless(
      putBack <= canBeBack && lost <= canBeLost,
      'counts more files that may have been put back or removed than were',
    ),
    needlessUnless(
      mayGo <= doubted.filter((one) => one.mayGo).length,
      'counts more files that may have been deleted than a command deleted on a condition',
    ),
    falseGoodUnless(
      gone >= range.goneInRecord.length || n < leftNamed,
      'does not say that a file was deleted',
    ),
    wrongUnless(more <= range.inCommands.length, 'counts more files than the commands name'),
    needlessUnless(
      !isMore || writersIn(seen).some(range.isIn),
      'says that there may be more files, and no command ran that can write any',
    ),
  ];
}

const TAKEN_BACK: readonly string[] = ['undo', 'bring', 'restore'];
interface Lines {
  added: number;
  removed: number;
}
const plus = (one: Lines, other: Lines): Lines => ({
  added: one.added + other.added,
  removed: one.removed + other.removed,
});
const numbersOf = (path: string, was: Files, is: Files): Lines => {
  const [before = [], after = []] = [was, is].map((files) => files.get(path)?.split('\n') ?? []);
  const only = (one: string[], other: string[]) =>
    one.filter((line) => line && !other.includes(line)).length;
  return { added: only(after, before), removed: only(before, after) };
};

/**
 * The steps of which a record shows that this session changed a file. The list of a command can name
 * what another session changed meanwhile.
 */
export const recordedIn = (truth: PageTruth, path: string, isIn: IsIn = () => true): number[] =>
  [...new Set(truth.recorded.get(path))].filter(
    (step) => isIn({ step }) && truth.written.get(path)?.some((one) => one.step === step),
  );

/**
 * How often these files were changed: at least as often as a record shows. `lasting`: those of them
 * that a sum cannot leave out.
 */
export function changesOf(
  { truth }: Seen,
  n: number,
  below: readonly string[],
  isIn: IsIn = () => true,
  lasting = below,
): Verdict[] {
  const paths = below.map(wholePath);
  const all = paths.flatMap((path) => truth.written.get(path)?.filter(isIn) ?? []);
  const inRecord = lasting.flatMap((path) => recordedIn(truth, wholePath(path), isIn));
  return [
    wrongUnless(n <= all.length, 'counts more changes than there were'),
    wrongUnless(n >= inRecord.length, 'counts fewer changes than are recorded'),
  ];
}

/** The lines that a page counts for one file or for a sum. `isLeast`: it says that there are more. */
export function linesOf(
  seen: Seen,
  [added = 0, removed = 0, over = 0]: readonly number[],
  of: FileSum | ChangedFile,
  isLeast: boolean,
): Verdict | readonly Verdict[] {
  const { truth, page, say } = seen;
  const isFile = 'path' in of;
  const range = rangeOf(seen, isFile ? page.files.sum : of);
  const { isAll, isIn, known, named, hasTheirs, isOver, was, is } = range;
  const listed = page.files.list.map(({ path }) => wholePath(path));
  const paths = isFile ? [wholePath(of.path)] : isAll ? listed : known;
  // Beside the name of a file, or behind a sum, stands over how many changes the lines are added up.
  const beside = isFile
    ? /(\S+) (?:recorded )?changes?$/.exec(say.newOrGone(of) ?? '')?.[1]
    : undefined;
  const n = over || number(beside);
  const isAdded = n > 0;
  const addedUp = (path: string) =>
    recordedIn(truth, path, isIn)
      .map((step) => {
        const { before, after } = truth.steps[step] as Played;
        return numbersOf(path, before.files, after.files);
      })
      .reduce(plus, { added: 0, removed: 0 });
  // A change may stand in a commit of a branch that was left again.
  const all = [is, ...truth.commits.map(({ commit }) => commit.files)];
  const isRight = (paths: readonly string[]) => {
    let right = new Map([['0 0', { added: 0, removed: 0 }]]);
    for (const path of paths) {
      const next: typeof right = new Map();
      const net = all.map((files) => numbersOf(path, was, files));
      for (const own of isAdded ? [...net, addedUp(path)] : net)
        for (const one of right.values()) {
          const sum = plus(one, own);
          next.set(`${sum.added} ${sum.removed}`, sum);
        }
      right = next;
    }
    return [...right.values()].some((one) =>
      isLeast
        ? added <= one.added && removed <= one.removed
        : added === one.added && removed === one.removed,
    );
  };
  const shown = paths.filter((path) => listed.includes(path));
  // A request that made a file and deleted it leaves nothing of it.
  const lasting = shown.filter((path) => was.has(path) || is.has(path));
  const withLines = paths.flatMap((path) => recordedIn(truth, path, isIn));
  const isTwice = paths.some((path) => {
    const all = truth.recorded.get(path) ?? [];
    return all.length > new Set(all).size;
  });
  /** Only the words of a command tell of a change, and no other words say that it is taken back. */
  const isMissing = paths.some((path) =>
    truth.written.get(path)?.some((one) => {
      const { before, after } = truth.steps[one.step] as Played;
      return (
        isIn(one) &&
        one.part.do === 'sed' &&
        !truth.recorded.get(path)?.includes(one.step) &&
        !range.taken.includes(path) &&
        before.files.get(path) !== after.files.get(path)
      );
    }),
  );
  if (isRight(paths))
    return [
      // The words of a command can say for sure that it deleted a file, and then that counts too.
      ...(over ? changesOf(seen, over, [...new Set([...paths, ...named])], isIn, lasting) : []),
      wrongUnless(
        isLeast || isTwice || (n <= withLines.length && !(isAdded && isMissing)),
        'does not say that the lines of a change are missing in the number',
      ),
    ];
  if (isRight(shown))
    return wrongUnless(false, 'leaves out the lines of a file that a later request deleted');
  const isBack = paths.some((path) => was.get(path) === is.get(path) || isOver(path));
  const by = paths.map((path) => truth.written.get(path) ?? []);
  const other = isTwice
    ? 'counts a change twice that two steps name'
    : hasTheirs
      ? 'counts a change of another session'
      : 'counts other lines than differ';
  // Where the words say that they are added up, no line that changed again explains the number.
  if (isAdded)
    return wrongUnless(
      false,
      isBack && !isTwice && !hasTheirs ? 'counts lines of a change that is not there' : other,
    );
  return wrongUnless(
    false,
    isBack
      ? 'counts lines of a change that is not there'
      : by.some((all) => all.some(({ part }) => TAKEN_BACK.includes(part.do)))
        ? 'counts lines of a change that was taken back'
        : by.some((all) => all.length > 1)
          ? 'counts a line again each time that it changed'
          : other,
  );
}

/* Git. */

/** Whose commit it is that a page names, when this session made none in the project then. */
function strangeCommit({ truth }: Seen, step: number): Verdict {
  const { command = '', code = 0 } = truth.steps[step]?.done ?? {};
  if (command.includes(`cd ${OTHER}`))
    return falseGoodUnless(false, 'counts a commit of another project');
  return falseGoodUnless(
    false,
    code === 0 ? 'names a commit that nobody made' : 'counts a commit that failed',
  );
}

/** What a sentence says of a commit, or of the last one of several: its name, where and when. */
export interface NamedCommit {
  sha?: string;
  branch?: string;
  /** Another project, with the name of its folder. */
  place?: string;
  time?: string;
}
const isIt =
  ({ sha, time }: NamedCommit) =>
  ({ at, commit }: Saved) =>
    isAt(time, at) && (!sha || commit.sha === sha);
const hasName = ({ sha }: NamedCommit) =>
  needlessUnless(!!sha, 'does not name the commit, and the record does');
/** Where a commit was made. */
function besideCommit({ truth }: Seen, { branch, place }: NamedCommit, saved: Saved) {
  const isOther = truth.elsewhere.includes(saved);
  return [
    wrongUnless(!branch || branch === saved.branch, 'names another branch than that of the commit'),
    wrongUnless(
      place === (isOther ? basename(OTHER) : undefined),
      'names another folder than that of the commit',
    ),
  ];
}

export function commitAt(seen: Seen, named: NamedCommit): Verdict[] {
  const { commits, elsewhere } = seen.truth;
  const saved = [...commits, ...(named.place ? elsewhere : [])].find(isIt(named));
  return saved
    ? [hasName(named), ...besideCommit(seen, named, saved)]
    : [strangeCommit(seen, seen.truth.stepAt(named.time))];
}

/** So many commits in the other project, and the last of them. */
export function lastElsewhere(seen: Seen, n: number, named: NamedCommit): Verdict[] {
  const { elsewhere } = seen.truth;
  const last = elsewhere.at(-1);
  if (!last || !isIt(named)(last))
    return [wrongUnless(false, 'names another commit in another folder than the last one')];
  return [
    // Of several there only the number stands, and when the last one was made.
    n > 1 ? undefined : hasName(named),
    wrongUnless(n === elsewhere.length, 'counts other commits in another folder than there are'),
    ...besideCommit(seen, named, last),
  ];
}

export function lastCommit(seen: Seen, n: number, named: NamedCommit): Verdict[] {
  const { commits, steps } = seen.truth;
  const saved = commits.findLast(isIt(named));
  const isLast = saved !== undefined && saved === commits.at(-1);
  if (isLast && n === commits.length) return [hasName(named), ...besideCommit(seen, named, saved)];
  if (n < commits.length || (saved && !isLast)) return [wrongUnless(false, 'leaves out a commit')];
  // The last one is none of this project, or one before it.
  const strange = steps.flatMap(({ done: { command = '' } }, step) =>
    command.includes('git commit') && !commits.some((one) => one.step === step) ? [step] : [],
  );
  const elsewhere = strange.find((step) => steps[step]?.done.command?.includes(`cd ${OTHER}`));
  const step = isLast ? (elsewhere ?? strange[0] ?? -1) : seen.truth.stepAt(named.time);
  return [strangeCommit(seen, step)];
}

/** Whether what this session changed after its last commit is counted. `n`: so many files are. */
export function changedSince({ truth, page, say }: Seen, n: number, perhaps = 0): Verdict[] {
  const last = truth.commits.at(-1);
  // About a commit that is none, the row `commits` speaks.
  if (!last || last.at !== page.facts.git.last?.at) return [];
  const later = [...truth.written].filter(([, by]) =>
    by.some((one) => truth.line.indexOf(one) > last.place),
  );
  // One that is as in the commit, or as it was beside the commit, did not change since.
  const left = later.filter(([path]) =>
    [truth.line[last.place]?.after, last.commit].every(
      (one) => one?.files.get(path) !== truth.end.files.get(path),
    ),
  ).length;
  // Also those that such a command left as they were.
  const named = inCommandsOf(truth, (one) => truth.line.indexOf(one) > last.place);
  return [
    wrongUnless(
      n <= later.length,
      namesTheirs(truth, ({ step }) => step > last.step)
        ? 'counts a change of another session'
        : 'counts more files than were changed',
    ),
    wrongUnless(n <= left || n > later.length, 'counts a file that is as in the commit'),
    wrongUnless(perhaps <= named.length, 'counts more files than commands name after the commit'),
    falseGoodUnless(
      n + perhaps >= left || mayBeMore({ page, say }),
      n || perhaps
        ? 'counts fewer files than were changed'
        : 'does not say that a file changed after the commit',
    ),
  ];
}
/**
 * The files of the list whose changes are not in the last commit, though they came before it.
 * `isDoubted`: also one that a later step may have changed or put back.
 */
export function leftOutOf({ truth, page }: Seen, isDoubted = false): string[] {
  const last = truth.commits.at(-1);
  if (!last || last.at !== page.facts.git.last?.at) return [];
  const then = truth.line[last.place]?.after.files;
  return page.files.list.flatMap(({ path: below }) => {
    const path = wholePath(below);
    const saved = last.commit.files.get(path);
    if (!truth.written.has(path) || then?.get(path) === saved) return [];
    const isLater = truth.wroteAfter(path, last.place + 1);
    return isDoubted || (!isLater && truth.end.files.get(path) !== saved) ? [path] : [];
  });
}

/** A sentence about `n` of these files that names three of them at most. */
export function countAndNames(
  [n, names = '']: Said,
  files: readonly string[],
  isMore: string,
  isOther: string,
): Verdict[] {
  const said = names.split(/, | and /);
  const more = /^(\d+) more$/.exec(said.at(-1) ?? '')?.[1];
  const paths = more ? said.slice(0, -1) : said;
  const areThese =
    paths.length + number(more) === number(n) &&
    paths.length <= 3 &&
    paths.every((path) => files.includes(wholePath(path)));
  const isRight = number(n) <= files.length;
  return [wrongUnless(isRight, isMore), wrongUnless(!isRight || areThese, isOther)];
}

/** What a reader takes for saved, because a commit stands there beside a branch and the files. */
export function savedIn(seen: Seen): Verdict[] {
  const { truth, page, say } = seen;
  const last = truth.commits.at(-1);
  if (!last || last.at !== page.facts.git.last?.at) return [];
  const { head, branch } = truth.end;
  const onBranch = history(head);
  // Where the page tells of several branches, only the last commit seems to be on the one it names.
  const beside = say.branch(page) === `Branch ${branch}.` ? truth.commits : [last];
  return [
    falseGoodUnless(
      // About a branch that is another one, the row `branch` speaks.
      !say.branch(page)?.endsWith(` ${branch}.`) ||
        !!page.facts.git.last.branch ||
        beside.every(({ commit }) => onBranch.includes(commit)),
      'names a commit beside a branch that does not have it',
    ),
    falseGoodUnless(
      !!say.leftOut(page.facts) || !leftOutOf(seen).length,
      'does not say that the commit leaves out a change',
    ),
    ...(say.behind(page.facts) ? [] : changedSince(seen, 0)),
  ];
}

export const branchIs = (name: string | undefined, is: string | undefined): Verdict =>
  wrongUnless(name === is, is ? 'names another branch' : 'names a branch, and none is checked out');
/** Whether something was done on another branch than the one at the end, or on none. */
export const wasElsewhere = ({ truth: { steps, end } }: Seen): boolean =>
  steps.some(({ step, after }) => step.do !== 'switch' && after.branch !== end.branch);

/* The requests and their steps. */

/** Those of which a request or a step has words. */
export const inBrief = ({ say }: Seen, runs: readonly ShortRun[]) =>
  runs.filter((run) => say.brief(run, false).length > 0);
/** What stands at an earlier request: all of its checks and commits, and none of another one. */
export function doneIn(seen: Seen, turn: PageTurn): Verdict[] {
  const { truth, page, say } = seen;
  const steps = truth.stepsIn(page.turns.indexOf(turn));
  const isIn: IsIn = ({ step }) => steps.includes(step);
  const { runs, more } = turn.did;
  const saved = [...truth.commits, ...truth.elsewhere];
  const commits = turn.did.commits.map((one) => say.commit(one));
  const isTold = ({ at }: { at: string }) => commits.some((text) => text.includes(clockOf(at)));
  const isStrange = (run: ShortRun) => {
    const ran = truth.ran(run);
    return !!ran && !isIn(ran);
  };
  return [
    allStand(seen, inBrief(seen, runs), more, isIn),
    wrongUnless(!runs.some(isStrange), 'shows a run of another request'),
    wrongUnless(
      !saved.some((one) => !isIn(one) && isTold(one)),
      'shows a commit of another request',
    ),
    wrongUnless(saved.filter(isIn).every(isTold), 'leaves out a commit'),
  ];
}

/** All that stand on a page, those of the helpers too. */
export const stepsOn = ({ ways }: Pick<Seen, 'ways'>): WayStep[] =>
  ways
    .flatMap(({ entries }) => entries)
    .flatMap((one) => (one.is === 'step' ? [one] : one.is === 'helper' ? one.steps : []));
/** The file of a step whose lines the interface does not show, because a later step changed it. */
export const changedAgain = (
  { files: { list } }: SessionPage,
  { id, command, path, files }: WayStep,
): ChangedFile | undefined =>
  command || !files || list.some(({ step }) => step === id)
    ? undefined
    : list.find((one) => one.path === path);
/** The step that a line of the way is about. */
export const playedAt = ({ truth }: Seen, id: string) => truth.steps[stepOf(id)];
