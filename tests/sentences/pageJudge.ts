import { basename } from 'node:path/posix';
import type { runGroups, Say } from '../../packages/core/src/facts/index.ts';
import type {
  After,
  ChangedFile,
  FileSum,
  PageWay,
  Run,
  SessionPage,
  SessionRow,
  ShortRun,
  WayStep,
} from '../../packages/protocol/src/index.ts';
import { changes, type Files, type Played } from './folderModel.ts';
import { NOT_KNOWN, type PageTruth, type Ran, shortName, type Way } from './pageTruth.ts';
import { DAY, stepOf } from './record.ts';
import { CWD, FILES, OTHER, PLACES, UNSEEN } from './session.ts';

/* What the rows of `pageRows.ts` ask: whether something that a page says holds, and if not, why. */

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
export const number = (text: string | undefined) => Number((text ?? '0').replaceAll(',', ''));
export const isAt = (clock: string | undefined, iso: string | undefined) =>
  clock === iso?.slice(11, 16);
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

/** The same command, so that a later run takes the place of an earlier one. */
export const isSame = (one: Ran, other: Ran) =>
  one.name === other.name &&
  one.in === other.in &&
  (one.end === 'empty') === (other.end === 'empty');
/** A later run that answers for this one too: the same command here or in a folder above. */
export const isAnswer = (later: Ran, ran: Ran) => {
  const [own, other] = [ran, later].map(({ check }) => check.command.replace(/^cd \S+ && /, ''));
  return (
    later.place > ran.place &&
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
  // Which of several failed stands beside it.
  if (run.among && isBad) return falseBadUnless(ran.code !== 0, 'the command did not fail');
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

/** The runs that stand there as the last ones. One line can stand for several of a command. */
const listedIn = ({ truth, page }: Seen): Ran[] =>
  page.facts.runs.flatMap((run) => {
    const ran = truth.ran(run);
    const names = [run.check, ...(run.among ?? [])];
    const isAmong = (one: Ran) => one.step === ran?.step && names.includes(shortName(one));
    if (run.among) return truth.runs.filter(isAmong);
    return ran ? (ran.of ?? [ran]) : [];
  });
/** Whether nobody misses the first one where the second stands. */
const standsFor = (last: Ran, one: Ran) =>
  last.place >= one.place &&
  (isSame(last, one) ||
    isAnswer(last, one) ||
    // A run of all tests takes the place of one of a part of them too.
    (one.name === 'part' && last.name === 'test' && last.in === one.in));
/** Every check has a run there, or as many as are left out are counted. */
export function allStand(seen: Seen): Verdict {
  const { truth, page } = seen;
  const listed = listedIn(seen);
  const left = truth.runs.filter(
    (one) =>
      truth.shows(one) !== 'nothing' &&
      // One that looked at something else is none of the last runs.
      !truth.mayStandApart(one) &&
      !listed.some((last) => isSame(last, one) || standsFor(last, one)),
  );
  const checks = new Set(left.map((one) => `${one.name} ${one.in} ${one.end === 'empty'}`));
  const isFailure = left.some((one) => truth.shows(one) === 'failed');
  return (isFailure ? falseGoodUnless : wrongUnless)(
    checks.size <= page.facts.more,
    isFailure ? 'leaves out a check that failed' : 'leaves out a check',
  );
}

/** A run that stands there as the last one of its check. */
export function standing(seen: Seen, run: ShortRun): Verdict[] {
  const { truth } = seen;
  const ran = truth.ran(run);
  if (!ran) return [];
  const aside = truth.asideOf(ran);
  const listed = listedIn(seen);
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
  /** A later run of the same check that stands nowhere, and no later one stands there for it. */
  const isLeftOut = (one: Ran) =>
    isSame(one, ran) &&
    one.place > ran.place &&
    truth.shows(one) !== 'nothing' &&
    !truth.mayStandApart(one) &&
    !listed.some((last) => standsFor(last, one));
  const accuses = { passed: falseGoodUnless, failed: falseBadUnless, nothing: wrongUnless };
  const later = truth.runs.filter((one) => isListed(one) && truth.shows(one) !== 'nothing');
  // One that stands for several is old once each of them ran again.
  const isOld = run.among
    ? !run.amongStep &&
      !run.amongMore &&
      [run.check, ...run.among].every((name) =>
        later.some((one) => one.place > ran.place && shortName(one) === name),
      )
    : later.some((one) => isAnswer(one, ran));
  return [
    accuses[truth.shows(ran)](!isOld, 'stands beside a later run of the same check'),
    aside && accuses[truth.shows(ran)](false, `takes a run on ${LOOKED[aside]} for the last one`),
    isHidden
      ? (truth.shows(before) === 'failed' ? falseGoodUnless : falseBadUnless)(
          false,
          `leaves out a ${truth.shows(before) === 'failed' ? 'failure' : 'pass'} of the files as they are, for a run on ${LOOKED[aside]}`,
        )
      : undefined,
    falseGoodUnless(
      !!run.again || !truth.runs.some(isLeftOut),
      'leaves out a later run of the same check',
    ),
  ];
}

/** Files that a run saw with other bytes, and of which nothing is said. */
export function silentOn(
  { truth }: Seen,
  run: ShortRun,
  isSaid: (path: string) => boolean,
): Verdict[] {
  const ran = truth.ran(run);
  // One in another folder says so.
  if (!ran || run.where) return [];
  return [...truth.others(ran)].flatMap(([path, way]) =>
    (run.end === 'failed' ? falseBadUnless : falseGoodUnless)(
      isSaid(path),
      `does not say that the run looked at ${LOOKED[way]}`,
    ),
  );
}
/**
 * What each reader finds for a run, which stands at the run itself, below it and its neighbours, or
 * once below all runs.
 */
export const saidOf = ({ groups, page, say }: Seen, run: Run) =>
  groups.map(({ shown, rest, all }) => {
    const group = [...shown, ...rest].find(({ runs }) => runs.includes(run));
    const set = group?.sets.find(({ runs }) => runs.includes(run));
    const both = [group, all?.runs.includes(run) ? all : undefined];
    return {
      notes: set?.quiet
        ? [...set.notes, ...(both[1] ? (all?.notes ?? []) : [])]
        : say.notes(page, run),
      after: both.flatMap((one) => one?.after ?? []),
    };
  });
/** Whether one of these says that a file changed after a run, or that a command may have changed it. */
export const isSaidIn = (all: readonly After[]) => (path: string) =>
  all.some(
    ({ changed, more, perhaps, shared = [], wrote, others }) =>
      wrote.length > 0 ||
      !!more ||
      [...changed.map((one) => one.path), ...perhaps, ...shared, ...others.map((one) => one.path)]
        .map(wholePath)
        .includes(path),
  );

const NOT_TAKEN = 'says that a file may have been put back, and nothing did that';
/** A file of which a page says that a later command may have put it back, or removed it. */
export function isPutBack({ truth }: Seen, below: string, isRemoved: boolean): Verdict {
  const path = wholePath(below);
  const by = truth.takenBy(path).at(-1);
  if (!by) return needlessUnless(false, NOT_TAKEN);
  // As that command left it. What wrote it again later stands in no record, or it would count.
  const isThere = by.after.files.has(path);
  return isRemoved
    ? falseBadUnless(!isThere, 'says that a file may have been removed, and it is there')
    : falseGoodUnless(isThere, 'says that a file may have been put back, and it is gone');
}

/** A file as a page names it: gone, one with words and no code, or one that Git may have put back. */
type Named = Pick<ChangedFile, 'path' | 'kind' | 'gone' | 'lost'> & { back?: string | true };
const isDocument = (path: string) => path === FILES.readme || path === FILES.guide;

/** A file that is called changed or deleted after a run. */
function cameAfter(seen: Seen, ran: Ran, one: Named): Verdict {
  const { truth } = seen;
  const { path: below, kind, gone, back: isBack, lost } = one;
  const path = wholePath(below);
  const [was, now] = [truth.before(ran.place), truth.end].map(({ files }) => files.get(path));
  const back = backBy(truth, path, ran.place);
  if (gone && !isBack)
    return falseBadUnless(now === undefined, `calls a file deleted that is there: ${back}`);
  if (!truth.lastChange(path, ran.place))
    return falseBadUnless(false, 'says that a file changed after a run, and it changed before');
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
/** Whether such a line names them: so many of them, or the one by its time. */
export const namesRuns = (seen: Seen, isIt: IsLater, [n, time]: Said): Verdict =>
  wrongUnless(
    groupsWith(seen, isIt).every(
      ({ runs: [run, ...others] }) =>
        (!n || number(n) === others.length + 1) &&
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
  'the last [<completed> ]{{run|@N runs} of @X|[@N ]@X run[s]}[ <in the folder of the session|in the folder “@X”|in another folder, “@X”|in several folders|in a folder that is not recorded>]';
export const NO_FOLDER = 'says that no folder is recorded, and the command names it';
/**
 * The runs that these words may mean: `all` of that check, the `runs` up to the last one, and those
 * that a page may take for this `last` one.
 */
function runsMeant(
  { truth }: Seen,
  [completed, , check, , begin, where, inside, outside]: Said,
): { all: Ran[]; runs: Ran[]; last: Ran[] } {
  const place = Object.values(PLACES).find((one) => basename(one) === outside) ?? outside;
  const folder = place ?? (inside ? `${CWD}/${inside}` : CWD);
  const isAny = !where || /^in (?:several folders|a folder that is not recorded)$/.test(where);
  // Several test runs of one command stand there as one.
  const names = (check ?? `${begin} run`).split(/, | and /);
  const all = truth.runs.filter(
    (ran) => names.includes(shortName(ran)) && (isAny || folderOf(ran) === folder),
  );
  // One that did not start is no run, as long as there is another.
  const begun = all.filter(({ end }) => end !== 'absent');
  const runs = begun.length ? begun : all;
  if (!completed) return { all, runs, last: runs.slice(-1) };
  const results = runs.map((ran) => truth.resultsOf(ran));
  const known = results.findLastIndex((all) => all.some((one) => one !== NOT_KNOWN));
  // Where a result can be read or not, a page may take the run before it for the last one.
  const sure = results.findLastIndex((all) => !all.includes(NOT_KNOWN));
  return { all, runs: runs.slice(0, known + 1), last: runs.slice(Math.max(sure, 0), known + 1) };
}
/** Each command names its folder, so no line has to say that it is not recorded. */
export const knowsFolder = ([, , , , , where]: Said): Verdict =>
  needlessUnless(!where?.endsWith('not recorded'), NO_FOLDER);
/** Files that are called changed or deleted after the last run of a check. */
export function cameAfterLast(seen: Seen, said: Said, files: readonly Named[]): Verdict[] {
  const { all, last } = runsMeant(seen, said);
  const newest = last.at(-1);
  if (!newest) {
    const [isDone, isThere] = [0, 5].map(
      (at) => runsMeant(seen, said.with(at, undefined)).runs.length > 0,
    );
    const why = isDone
      ? 'calls a run completed that has no result'
      : 'names a run that nobody made';
    return [wrongUnless(false, isThere ? 'names another folder' : why)];
  }
  const isUnknown = seen.truth.resultsOf(newest)[0] === NOT_KNOWN;
  return files.map((one) => {
    const isWritten = ({ place }: Ran) => seen.truth.wroteAfter(wholePath(one.path), place);
    const meant = last.findLast(isWritten);
    return !meant && all.some(isWritten)
      ? wrongUnless(false, isUnknown ? NOT_LAST : 'does not say which of several runs it means')
      : cameAfter(seen, meant ?? newest, one);
  });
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
    const by = truth.takenBy(path).at(-1);
    const isAway = by?.after.files.has(path) === false;
    const isBoth = how === 'put back or removed';
    const isBack = !!how && (!isSome || (!!by && (isBoth || isAway === (how === 'removed'))));
    const isLost = isBack && (isBoth ? isAway : how === 'removed');
    const kind = name === one ? 'code' : 'text';
    return {
      ...{ path, kind },
      ...(isGone ? { gone: true } : {}),
      ...(isBack ? { back: true } : {}),
      ...(isLost ? { lost: true } : {}),
    } as Named;
  });
  const isNone = isSome && !more && !named.some(({ back }) => back);
  return { named, n: named.length + more, isNone };
}
export const filesInRow = (seen: Seen, said: Said): Verdict[] =>
  cameAfterLast(seen, said.slice(2), namedInRow(seen, said).named);
export function lateInRow(seen: Seen, said: Said): Verdict[] {
  const { truth } = seen;
  const { named, n, isNone } = namedInRow(seen, said);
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
    ...filesInRow(seen, said),
    knowsFolder(said.slice(2)),
    needlessUnless(!isNone, NOT_TAKEN),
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

/** The scripts that changed a file of which no record says it. Nobody can read that in their words. */
export const unseenIn = ({ truth }: Seen) =>
  truth.line.filter(({ step, part }, place) => {
    if (part.do !== 'script' || !part.hit) return false;
    const files = changes(truth.before(place).files, truth.line[place]?.after.files ?? new Map());
    return files.some(({ path }) => !truth.recorded.get(path)?.includes(step));
  });

/* What changed. */

type IsIn = (one: { step: number }) => boolean;
/** Whether a command of these steps has a file in its list that another session changed meanwhile. */
export const namesTheirs = (truth: PageTruth, isIn: IsIn): boolean =>
  truth.line.some(({ step, part }) => {
    if (!isIn({ step }) || part.do !== 'check' || !part.whose || !part.during) return false;
    return !!truth.recorded.get(FILES[part.during])?.includes(step);
  });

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
  /** Those that a command names, or that another session changed while one ran. */
  const inCommands = PATHS.filter((path) =>
    truth.line.some(
      ({ step, part }) =>
        isIn({ step }) &&
        (namesFile(truth.steps[step]?.done.command ?? '', path) ||
          (part.do === 'check' && !!part.whose && FILES[part.during ?? 'pay'] === path)),
    ),
  );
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
  /** The request, or the session, left it as it was, and no commit says otherwise. */
  const isAsBefore = (path: string) =>
    was.get(path) === is.get(path) &&
    !truth.commits.some(
      ({ step, commit: { files, parent } }) =>
        isIn({ step }) && files.get(path) !== parent?.files.get(path),
    );
  /** It was deleted, and is there again out of another commit. */
  const isOver = (path: string) => {
    const last = truth.written.get(path)?.findLast(isIn);
    return !!last && !last.after.files.has(path) && is.has(path);
  };
  const taken = written.filter((path) => truth.takenBy(path, isIn).length > 0);
  const own = { written, known, named, inCommands, made, gone, goneInRecord, taken };
  return { ...own, isAll, isIn, hasTheirs, isAsBefore, isOver, was, is };
}

/**
 * The numbers of a sum: all files, of them the new and the deleted ones and those that a later
 * command may have put back or removed, and possibly more.
 */
interface Counted {
  n: number;
  made: number;
  gone: number;
  back: number;
  lost: number;
  more: number;
}
/** How many files changed. */
export function countOf(seen: Seen, counted: Counted, sum: FileSum): Verdict[] {
  const { n, made, gone, back: putBack, lost, more } = counted;
  const range = rangeOf(seen, sum);
  const { isAll, written, named, hasTheirs, isAsBefore, is } = range;
  const back = range.gone.filter((path) => is.has(path));
  const removed = range.taken.filter((path) => !is.has(path)).length;
  // Something beside the number says that there may be more.
  const isHinted = more > 0 || (sum === seen.page.files.sum && seen.page.files.wrote.length > 0);
  const [left, leftNamed] = [written, named].map(
    (paths) => paths.filter((path) => !isAsBefore(path)).length,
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
      `calls a file deleted that is there: ${backBy(seen.truth, back[0] ?? '')}`,
    ),
    needlessUnless(
      putBack <= range.taken.length - removed && lost <= removed,
      'counts more files that may have been put back or removed than were',
    ),
    falseGoodUnless(
      gone >= range.goneInRecord.length || n < leftNamed,
      'does not say that a file was deleted',
    ),
    wrongUnless(more <= range.inCommands.length, 'counts more files than the commands name'),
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

/** How often these files were changed: at least as often as a record shows. */
export function changesOf(
  { truth }: Seen,
  n: number,
  below: readonly string[],
  isIn: IsIn = () => true,
): Verdict[] {
  const paths = below.map(wholePath);
  const all = paths.flatMap((path) => truth.written.get(path)?.filter(isIn) ?? []);
  const inRecord = paths.flatMap((path) => [
    ...new Set(truth.recorded.get(path)?.filter((step) => isIn({ step }))),
  ]);
  return [
    wrongUnless(n <= all.length, 'counts more changes than there were'),
    wrongUnless(n >= inRecord.length, 'counts fewer changes than are recorded'),
  ];
}

/** The lines that a page counts for one file or for a sum. */
export function linesOf(
  seen: Seen,
  [added = 0, removed = 0, over = 0]: readonly number[],
  of: FileSum | ChangedFile,
): Verdict | readonly Verdict[] {
  const { truth, page, say } = seen;
  const isFile = 'path' in of;
  const range = rangeOf(seen, isFile ? page.files.sum : of);
  const { isAll, isIn, known, hasTheirs, isOver, was, is } = range;
  const listed = page.files.list.map(({ path }) => wholePath(path));
  const paths = isFile ? [wholePath(of.path)] : isAll ? listed : known;
  // Beside the name of a file, or behind a sum, stands over how many changes the lines are added up.
  const beside = isFile ? /(\S+) changes$/.exec(say.newOrGone(of) ?? '')?.[1] : undefined;
  const n = over || number(beside);
  const isAdded = n > 0;
  const addedUp = (path: string) =>
    [...new Set(truth.recorded.get(path)?.filter((step) => isIn({ step })))]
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
      of.least
        ? added <= one.added && removed <= one.removed
        : added === one.added && removed === one.removed,
    );
  };
  const shown = paths.filter((path) => listed.includes(path));
  const withLines = shown.flatMap((path) => [
    ...new Set(truth.recorded.get(path)?.filter((step) => isIn({ step }))),
  ]);
  const isTwice = paths.some((path) => {
    const all = truth.recorded.get(path) ?? [];
    return all.length > new Set(all).size;
  });
  if (isRight(paths))
    return [
      ...(over ? changesOf(seen, over, shown, isIn) : []),
      wrongUnless(
        !!of.least || isTwice || n <= withLines.length,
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
  if (isAdded) return wrongUnless(false, other);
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

export const commitAt = (seen: Seen, sha: string | undefined, time: string | undefined): Verdict =>
  seen.truth.commits.some(({ at, commit }) => isAt(time, at) && (!sha || commit.sha === sha))
    ? undefined
    : strangeCommit(seen, seen.truth.stepAt(time));

export function lastCommit(
  seen: Seen,
  n: number,
  sha: string | undefined,
  time: string | undefined,
): Verdict {
  const { commits, steps } = seen.truth;
  const named = commits.findLast((one) => isAt(time, one.at) && (!sha || one.commit.sha === sha));
  const isLast = named !== undefined && named === commits.at(-1);
  if (isLast && n === commits.length) return undefined;
  if (n < commits.length || (named && !isLast)) return wrongUnless(false, 'leaves out a commit');
  // The last one is none of this project, or one before it.
  const strange = steps.flatMap(({ done: { command = '' } }, step) =>
    command.includes('git commit') && !commits.some((one) => one.step === step) ? [step] : [],
  );
  const elsewhere = strange.find((step) => steps[step]?.done.command?.includes(`cd ${OTHER}`));
  return strangeCommit(seen, isLast ? (elsewhere ?? strange[0] ?? -1) : seen.truth.stepAt(time));
}

export const branchIs = (name: string | undefined, is: string | undefined): Verdict =>
  wrongUnless(name === is, is ? 'names another branch' : 'names a branch, and none is checked out');

/* The steps. */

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
