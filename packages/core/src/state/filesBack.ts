import { type CommandWrite, type CommandWrites, commandWrites } from '../shell/commandWrites.ts';
import {
  BUILT,
  isRemade,
  type Leaves,
  type MakesAgain,
  remakes,
  type Shows,
} from '../shell/makesAgain.ts';
import { isWithinFolder, pathBelow, resolveFolder } from '../verification/folders.ts';
import { forgetEdits, judgeRunsAgain, outdateRuns } from './editOrder.ts';
import { dropKind, filesThatLeft, hasLeft, knownName, noteLeft } from './fileChanges.ts';
import { madeCommit } from './gitWork.ts';
import { ownEntry } from './keyedRecord.ts';
import type { Activity, FileState, RunState, UnreadChange } from './runState.ts';

/*
 * Whether a file that went is there again after a step that does not name it. A program can write it
 * anew, and Git puts back what it holds. So what the session staged and committed after a file went is
 * followed from step to step: Git cannot bring back what the last commit does not have.
 */

/** A step, by the place of its call among all calls and its own place in that. */
interface Point {
  call: number;
  place: number;
}
const isBefore = (a: Point, b: Point) =>
  a.call < b.call || (a.call === b.call && a.place < b.place);

interface Move extends Point {
  from: string;
  to: string;
  isStaged: boolean;
}

interface Step extends Point {
  /** `may move` and `may make`: nobody knows whether it did. */
  does: Leaves['does'] | 'stashes' | 'moved' | 'may move' | 'may make';
  within?: readonly string[] | undefined;
  /** As in `Leaves`. */
  known?: true | undefined;
  to?: string | undefined;
  begins?: Leaves['begins'] | undefined;
  /** The branch of a commit, as Git printed it. */
  on?: string | undefined;
  by: Activity;
}

/** What the calls of a session left for later ones. Of a state that was read back it is read once. */
interface History {
  /** How many calls were read, and those of them that had not ended. */
  read: number;
  running: Set<string>;
  order: Map<string, number>;
  /** By the new name, the last one at the end. */
  moves: Map<string, Move[]>;
  /** Each file and folder that was moved, by the name it had. */
  moved: Set<string>;
  git: Step[];
  /** Those of them that change what is staged or in the last commit. */
  index: Step[];
  folders: Step[];
  /** Files whose whole text stood in a command. */
  whole: Set<string>;
  /** What was moved into a folder for temporary files, by its name there. */
  aside: Map<string, { path: string; callId: string }>;
}
const histories = new WeakMap<RunState, History>();

/** The files that a kind of step was not asked about. What it cannot bring back once it never can. */
interface Pool {
  read: number;
  files: Set<FileState>;
}
const pools = new WeakMap<RunState, Map<string, Pool>>();

export const inFull = (state: RunState, path: string) => resolveFolder(state.cwd, path) ?? path;
const pathIn = ({ cwd }: RunState, name: string) =>
  cwd && isWithinFolder(cwd, name) ? pathBelow(cwd, name) : name;

/** What happened up to this call, whose record is just read. */
function historyOf(state: RunState, a: Activity): History {
  const history = histories.get(state) ?? {
    ...{ read: 0, running: new Set<string>(), order: new Map(), moves: new Map() },
    ...{ moved: new Set<string>(), git: [], index: [], folders: [], whole: new Set<string>() },
    aside: new Map(),
  };
  histories.set(state, history);
  for (; history.read < state.activityOrder.length; history.read += 1) {
    const id = state.activityOrder[history.read] ?? '';
    history.order.set(id, history.read);
    history.running.add(id);
  }
  for (const id of history.running) {
    const call = ownEntry(state.activities, id);
    if (call?.status === 'running' && call !== a) continue;
    history.running.delete(id);
    if (call) takeIn(state, history, call);
  }
  return history;
}

/** Whether a file or a folder had this name once and was moved. */
export const wasMoved = (state: RunState, a: Activity, path: string): boolean =>
  historyOf(state, a).moved.has(inFull(state, path));

/**
 * The files of a folder that come back out of a folder for temporary files under the names that they
 * had there: those of which it is told since that they may have gone.
 */
export function comeBackFrom(state: RunState, a: Activity, outOf: string, to: string): string[] {
  const away = historyOf(state, a).aside.get(outOf);
  if (away?.path !== inFull(state, to)) return [];
  return (state.unreadChanges ?? []).flatMap(({ goes, callId, path = '' }) =>
    goes && callId === away.callId && isBelow(away.path, inFull(state, path)) ? [path] : [],
  );
}

/** Reads a call once more whose better record came, or whose words change after this. */
export function readOnceMore(state: RunState, a: Activity): void {
  const history = histories.get(state);
  if (!history) return;
  const others = (steps: readonly Step[]) => steps.filter(({ by }) => by !== a);
  history.git = others(history.git);
  history.index = others(history.index);
  history.folders = others(history.folders);
  const at = history.order.get(a.callId);
  for (const { path } of a.writes?.files ?? []) {
    const to = inFull(state, path);
    const known = history.moves.get(to)?.filter(({ call }) => call !== at);
    if (known) history.moves.set(to, known);
  }
  history.running.add(a.callId);
}

/** The words of a call that were not kept, because they change no file. */
export function readAgain({ input, reading }: Activity, state: RunState) {
  // What is left of a long command does not tell its steps.
  return input.kind === 'command' && !reading
    ? commandWrites(input.command, input.cwd || state.cwd)
    : undefined;
}

function takeIn(state: RunState, history: History, call: Activity): void {
  const at = history.order.get(call.callId) ?? 0;
  const isAsked = call.input.kind === 'command' && LEAVES.test(call.input.command);
  const writes = call.writes ?? (isAsked ? readAgain(call, state) : undefined);
  const printed =
    (call.result?.kind === 'command' ? call.result.outputExcerpt : call.errorExcerpt) ?? '';
  for (const one of writesOf(call)) {
    const { path, movedFrom, place = 0, staged, whole, doubtful, fresh, into } = one;
    if (into) history.aside.set(into, { path: inFull(state, path), callId: call.callId });
    if (whole) history.whole.add(inFull(state, path));
    // Nobody can bring back a name that its file had only for a moment.
    if (!movedFrom || fresh) continue;
    const [from, to] = [inFull(state, movedFrom), inFull(state, path)];
    const move = { call: at, place, from, to, isStaged: staged === true };
    const known = history.moves.get(to) ?? [];
    history.moves.set(to, known);
    history.moved.add(from);
    if (!known.some((one) => one.call === at && one.place === place)) insert(known, move);
    const does = doubtful ? 'may move' : 'moved';
    insert(history.folders, { does, within: [from], call: at, place, by: call });
  }
  if (!writes?.leaves && !writes?.makes) return;
  const hasCommitted = madeCommit(state, call);
  const hasFailed = (from: number, to: number) =>
    state.verifications.some(
      ({ callId, outcome, place = 0 }) =>
        callId === call.callId && outcome === 'fail' && place >= from && place < to,
    );
  const hasRun = ({ place, needs }: Pick<Leaves, 'place' | 'needs'>) =>
    needs === undefined || hasCommitted || !(call.isError || hasFailed(needs, place));
  const isDone = !(call.isError ? COMPLAINS_INSIDE : COMPLAINS).test(printed);
  type Left = Omit<Leaves, 'does' | 'needs'> & Pick<Step, 'on'>;
  const leaves = (does: Step['does'], one: Left) => {
    const { place, within, known, to, begins, on } = one;
    const step = { does, within, known, to, begins, on, call: at, place, by: call };
    insert(/folder|make/.test(does) ? history.folders : history.git, step);
    if (OF_INDEX.test(does)) insert(history.index, step);
    // Git can hold again what it did not hold any more.
    if (/^(?:unstages|rewinds)$/.test(does)) pools.delete(state);
  };
  const all = writes.leaves ?? [];
  const on = [...printed.matchAll(ON_BRANCH)].map(([, name]) => name);
  const isEach = on.length === all.filter(({ does }) => does === 'commits').length;
  for (const one of all) {
    const branch = one.does === 'commits' && isEach ? on.shift() : undefined;
    const isHere = !OF_INDEX.test(one.does) || ranHere(state, call, one);
    // Another project has other commits, and other files staged.
    if (isHere === false) continue;
    const isSure =
      isHere === true && (one.does === 'commits' ? hasCommitted : isDone && hasRun(one));
    if (one.does === 'switches') {
      const { within: [folder = rootOf(state)] = [], to, ...step } = one;
      // Another working tree has another branch.
      if (!isWithinFolder(rootOf(state), folder)) continue;
      leaves('switches', isSure && !TOOK_FILES.test(printed) ? { ...step, to } : step);
    } else if (one.does === 'commits' && isSure)
      leaves('commits', branch ? { ...one, on: branch } : one);
    // Of what makes less sure that a file is gone it is enough that it can have happened.
    else if (isSure || /^(?:unstages|rewinds|no folder)$/.test(one.does)) leaves(one.does, one);
    else if (one.does === 'folder') leaves('may make', one);
  }
  for (const one of writes.makes ?? []) if (one.by === 'stash' && isDone) leaves('stashes', one);
}
const LEAVES = /\b(?:gh|git|mkdir|rmdir)\b/;
const OF_INDEX = /^(?:(?:un)?stages|commits|rewinds)$/;

/** Whether a step of Git was about this project. A step that names files says so by their names. */
function ranHere(state: RunState, { input }: Activity, { within, folder }: Leaves) {
  if (within) return true;
  const root = rootOf(state);
  const ranIn = folder === undefined ? (input.kind === 'command' && input.cwd) || root : folder;
  if (ranIn !== null && isWithinFolder(root, ranIn)) return true;
  // A session can have begun in a folder below the one that Git knows.
  return ranIn === null || isWithinFolder(ranIn, root) ? undefined : false;
}

/** Git says this of files and never of a branch. */
export const TOOK_FILES = /^Updated \d+ paths? from the index/m;
/** How it tells a commit: `[main 1a2b3c4] Drop it`. */
const ON_BRANCH = /^\[(\S+)(?: \(root-commit\))? [0-9a-f]{7,40}\] /gm;
/** A push that was refused says nothing against the steps before it. */
const OF_PUSH =
  'failed to push|The current branch|No configured push|unable to access|Could not read from remote';
const COMPLAINT = `(?:(?:fatal|error|mkdir): (?!${OF_PUSH})|No local changes to save)`;
const COMPLAINS = new RegExp(`^${COMPLAINT}`, 'm');
/** Of a call that failed the text is kept in one line. */
const COMPLAINS_INSIDE = new RegExp(String.raw`(?:^|\s)${COMPLAINT}`);

/** Calls that run beside each other end in another order than they began. */
function insert<T extends Point>(list: T[], one: T): void {
  const last = list.at(-1);
  list.push(one);
  if (last && isBefore(one, last))
    list.sort((a, b) => (a.call === b.call ? a.place - b.place : a.call - b.call));
}

type Told = Pick<CommandWrite, 'path' | 'change' | 'movedFrom'> & Partial<CommandWrite>;

/** What the record of a call tells of files, and then what its words do. */
export function writesOf({ result, writes }: Activity): Told[] {
  const listed =
    result?.kind === 'fileChanges'
      ? result.changes.filter(({ applied }) => applied)
      : result?.kind === 'command'
        ? (result.changed?.files ?? [])
        : [];
  return [
    ...listed.map(({ path, change, movedFrom }) => ({ path, change, movedFrom })),
    ...(writes?.files ?? []).filter(({ failed }) => !failed),
  ] as Told[];
}

/** What of this call took a file away, by itself or with its folder, at the place that is known. */
export function tookAway(
  state: RunState,
  call: Activity | undefined,
  path: string,
  at: number | undefined,
): Told | undefined {
  if (!call) return undefined;
  const name = inFull(state, path);
  return writesOf(call).findLast(({ path, change, movedFrom, place = at }) => {
    const goes = movedFrom ?? (change === 'delete' ? path : undefined);
    const isThen = at === undefined || place === at;
    return isThen && goes !== undefined && isWithinFolder(inFull(state, goes), name);
  });
}

/** Whether a removal that stood at this point is staged, and committed, when a later step begins. */
function isKept(
  { index }: History,
  path: string,
  went: Point & { isStaged: boolean },
  until: Point,
) {
  let next = index.length;
  while (next > 0 && isBefore(went, index[next - 1] as Step)) next -= 1;
  let isStaged = went.isStaged;
  let commit: Step | undefined;
  for (; next < index.length; next += 1) {
    const step = index[next] as Step;
    if (!isBefore(step, until)) break;
    const { does, within } = step;
    if (within && !within.some((folder) => isWithinFolder(folder, path))) continue;
    if (does === 'stages') isStaged = true;
    else if (does === 'commits') commit ??= isStaged ? step : undefined;
    else if (does === 'unstages') isStaged = false;
    else [isStaged, commit] = [false, undefined];
  }
  return { isStaged: isStaged || commit !== undefined, commit };
}

/** The removal of a file, which is the last that changed it. */
const removedAt = (state: RunState, { order }: History, file: FileState) => ({
  name: inFull(state, file.path),
  ...{ call: order.get(file.lastCallId) ?? 0, place: file.lastChangePlace ?? 0 },
});

function isRemovalStaged(state: RunState, { path, lastCallId, lastChangePlace }: FileState) {
  const call = ownEntry(state.activities, lastCallId);
  return tookAway(state, call, path, lastChangePlace)?.staged === true;
}

/** A step that went back to a branch, and the one that left it before. */
interface Return {
  since: Step;
  at: Point;
  /** What that branch had when Git left it, as far as this session made it. */
  commits: ReadonlySet<Step>;
}

/** Whether what this step of Git brought is gone again after the return, which can be this step. */
const isUndone = ({ since, at }: Return, step: Point) =>
  !isBefore(step, since) && !isBefore(at, step);

/** Whether the branch to which a step went back had lost this name when Git left it. */
const isOut = (
  history: History,
  name: string,
  went: Point & { isStaged: boolean },
  { since, commits }: Return,
) => {
  const { commit } = isKept(history, name, went, since);
  return commit !== undefined && commits.has(commit);
};

/** The same for a file, by its removal or by its last move. */
function wentBefore(
  state: RunState,
  history: History,
  file: FileState,
  isRemoved: boolean,
  back: Return,
) {
  if (isRemoved) {
    const { name, ...went } = removedAt(state, history, file);
    return isOut(history, name, { ...went, isStaged: isRemovalStaged(state, file) }, back);
  }
  const [move] = namesOf(state, history, file.path, back.since);
  return move !== undefined && isOut(history, move.from, move, back);
}

/**
 * The step with which Git left a branch for the last time, when it is known where it was since. For
 * `-` that is the last step to a branch, as Git counts one to the same branch too.
 */
function leftAt({ git }: History, to: string, at: Point, first: string | undefined) {
  let left: Step | undefined;
  for (let n = git.length - 1; n >= 0; n -= 1) {
    const step = git[n] as Step;
    const { does, on } = step;
    if (!isBefore(step, at) || (does !== 'switches' && !on)) continue;
    const name = does === 'switches' ? step.to : on;
    if (name === to) return left;
    if (does !== 'switches') continue;
    if (to === '-') return name && step;
    if (!name || name === '-') return undefined;
    left = step;
  }
  return to === first ? left : undefined;
}

/** The commits of this session on the branch that Git left with this step. */
function commitsOf({ git }: History, until: Step, first: string | undefined): ReadonlySet<Step> {
  const branches = new Map<string, Set<Step>>();
  const named = (name: string | undefined) => {
    const its = (name && branches.get(name)) || new Set<Step>();
    if (name) branches.set(name, its);
    return its;
  };
  // Where nobody knows the name of a branch it has only what was made since Git came to it.
  let [before, now] = [named(undefined), named(first)];
  for (const step of git) {
    if (step === until) break;
    const { does, to, on, begins } = step;
    if (does === 'commits') {
      if (on) now = named(on);
      now.add(step);
    } else if (does === 'switches') {
      const here = now;
      if (to && begins) branches.set(to, new Set(begins === 'here' ? here : []));
      now = to === '-' ? before : named(to);
      before = here;
    }
  }
  return now;
}

/** A commit is no branch. What is there can be another one the next time. */
const IS_COMMIT = /^(?:HEAD|@)|[~^:]|@\{|^[0-9a-f]{7,40}$|^(?:origin|upstream)\/|^v?\d/;

/** The steps of a call that went back to a branch. */
function returnsOf(
  state: RunState,
  history: History,
  a: Activity,
  makes: readonly MakesAgain[],
  hasPassed: (place: number) => boolean,
): Return[] {
  const { git, order } = history;
  return makes.flatMap(({ by, place }) => {
    if (by !== 'other' || !hasPassed(place)) return [];
    const step = git.findLast((one) => one.by === a && one.place === place);
    if (step?.does !== 'switches' || step.begins || !step.to || IS_COMMIT.test(step.to)) return [];
    const at = { call: order.get(a.callId) ?? 0, place };
    const first = state.git.atStart?.branch;
    const since = leftAt(history, step.to, at, first);
    return since ? [{ since, at, commits: commitsOf(history, since, first) }] : [];
  });
}

/** Takes back what Git may have brought back between leaving a branch and going back to it. */
function goneWithBranch(state: RunState, history: History, back: Return): void {
  const { git, order } = history;
  let isLess = takeBack(state, ({ callId, place, what }, file) => {
    const by = ownEntry(state.activities, callId);
    if (!file || !by || !isUndone(back, { call: order.get(callId) ?? 0, place })) return false;
    if (!madeBy(state, by).some((one) => one.place === place && IS_GIT.test(one.by))) return false;
    return wentBefore(state, history, file, what === AGAIN, back);
  });
  const moves = [...history.moves.values()].flat().filter((move) => isBefore(move, back.since));
  for (const step of git) {
    if (step.does !== 'switches' || !isUndone(back, step)) continue;
    const makes = madeBy(state, step.by).filter(({ place }) => place === step.place);
    const isMoved = (name: string) =>
      moves.some((move) => isWithinFolder(move.from, name) && isOut(history, name, move, back));
    if (dropOldNames(state, step.by, makes, isMoved).size > 0) isLess = true;
  }
  if (isLess) judgeRunsAgain(state);
}

/** Whether Git ever had a file that was made here, before it went. */
function hasHad(
  state: RunState,
  history: History,
  file: FileState,
  by: string,
  went: Point & { name: string },
): boolean | 'perhaps' {
  if (!file.made) return true;
  const since = file.firstChangedAt;
  const its = history.index.filter(
    (one) =>
      (one.does === 'stages' || one.does === 'commits') &&
      (one.by.endedAt ?? since) >= since &&
      isBefore(one, went) &&
      (!one.within || one.within.some((folder) => isWithinFolder(folder, went.name))),
  );
  // A commit holds a new file only when it was staged by itself. `git commit -a` leaves it out.
  const staged = its.find(({ does, known }) => does === 'stages' && !known);
  if (
    staged &&
    (by === 'staged' || its.some((one) => one.does === 'commits' && !isBefore(one, staged)))
  )
    return true;
  // Somebody else may have committed it. Of a quiet commit nobody knows that it is of this session.
  const isThen = ({ at }: { at: string }) => at >= since && at < file.lastChangedAt;
  const quiet = state.git.commits.filter((one) => !one.sha && isThen(one));
  return state.git.headMoves.filter(isThen).length > quiet.length && 'perhaps';
}

/** Whether Git knows this file at this step, so that its own removal takes it. */
export const isKnownToGit = (state: RunState, a: Activity, file: FileState, place: number) => {
  const history = historyOf(state, a);
  const at = { call: history.order.get(a.callId) ?? 0, place };
  const now = { ...file, lastChangedAt: a.endedAt ?? a.startedAt };
  return hasHad(state, history, now, 'staged', { ...at, name: inFull(state, file.path) });
};

/** This name and those of the folders that it is in. */
export function outerNames(path: string): string[] {
  const names: string[] = [];
  for (let at = path.length; at > 0; at = path.lastIndexOf('/', at - 1))
    names.push(path.slice(0, at));
  return names;
}

const MOST_NAMES = 20;

/** The names that a file had before this point, the last one first, each with the move from it. */
function namesOf(state: RunState, history: History, path: string, until: Point): Move[] {
  const found: Move[] = [];
  let now = inFull(state, path);
  while (found.length < MOST_NAMES) {
    const before = found.at(-1) ?? until;
    let last: Move | undefined;
    for (const name of outerNames(now)) {
      const move = history.moves.get(name)?.findLast((one) => isBefore(one, before));
      if (move && (!last || isBefore(last, move))) last = move;
    }
    if (!last) break;
    const rest = pathBelow(last.to, now);
    now = rest === '' ? last.from : `${last.from}/${rest}`;
    found.push({ ...last, from: now });
  }
  return found;
}

/** The names that a file had before this step, the last one first. */
export const namesBefore = (
  state: RunState,
  a: Activity,
  path: string,
  place: number,
): string[] => {
  const history = historyOf(state, a);
  const until = { call: history.order.get(a.callId) ?? 0, place };
  return namesOf(state, history, path, until).map(({ from }) => from);
};

/**
 * Whether a folder is there before this step, as far as the calls tell it. `holds`: a file of the
 * session was in it, and nobody saw it go. `perhaps`: a step may have made it, or taken it away.
 */
export function isFolder(
  state: RunState,
  a: Activity,
  folder: string,
  place: number,
): boolean | 'holds' | 'perhaps' | undefined {
  const { folders, order } = historyOf(state, a);
  const until = { call: order.get(a.callId) ?? 0, place };
  // What was moved out of it, or made in it, shows that it was there.
  const shows = ({ does, within: [one = ''] = [] }: Step) =>
    does === 'moved' ? isBelow(folder, one) : MAKES.test(does) && isWithinFolder(folder, one);
  const takes = ({ does, within = [] }: Step) =>
    !MAKES.test(does) && within.some((one) => isWithinFolder(one, folder));
  const last = folders.findLast((step) => isBefore(step, until) && (shows(step) || takes(step)));
  const isNewer = ({ lastCallId, lastChangePlace = 0 }: FileState) =>
    !last || isBefore(last, { call: order.get(lastCallId) ?? 0, place: lastChangePlace });
  const holdsOne = Object.values(state.files).some(
    (file) =>
      isWithinFolder(folder, inFull(state, file.path)) &&
      isNewer(file) &&
      !isMadeBehind(a, file, place),
  );
  const isSure = !last?.does.startsWith('may ');
  if (last && isSure && shows(last)) return true;
  return holdsOne ? 'holds' : isSure ? last && false : 'perhaps';
}
const MAKES = /^(?:folder|may make)$/;

/** Whether only a step behind this place made the file, as the record before this one has told it. */
export const isMadeBehind = (a: Activity, file: FileState, place: number): boolean =>
  file.lastCallId === a.callId &&
  (file.lastChangePlace ?? 0) > place &&
  file.firstChangedAt >= a.startedAt;

const isBelow = (folder: string, path: string) => path !== folder && isWithinFolder(folder, path);

/** `since`: a `pop` brings back what its stash took, so what went before that stash is still gone. */
interface Ask extends MakesAgain {
  since?: Point;
}

/** What a step may have brought back, with the place of that step. */
export interface Back {
  gone: Map<FileState, number>;
  /** Files that may stand under names again that they had. `isLost`: and then not where they are. */
  moved: Map<FileState, { names: string[]; place: number; isLost: boolean }>;
}

/**
 * What these steps of a call may have brought back of all that went before them. Of two steps that
 * can both have done it the later one is told.
 */
export function whatMayBeBack(
  state: RunState,
  a: Activity,
  makes: readonly MakesAgain[],
  hasPassed: (place: number) => boolean,
  isShown: IsShown | undefined,
): Back {
  const back: Back = { gone: new Map(), moved: new Map() };
  // A `pop` takes files away again that a stash has put back, and so does the way back to a branch.
  if (filesThatLeft(state).length === 0 && !makes.some(({ by }) => /^(?:pop|other)$/.test(by)))
    return back;
  const history = historyOf(state, a);
  const call = history.order.get(a.callId) ?? 0;
  const steps = withoutStashes(state, history, a, makes, hasPassed);
  const returns = returnsOf(state, history, a, makes, hasPassed);
  for (const one of returns) if (one.since.call < call) goneWithBranch(state, history, one);
  for (const make of steps.toReversed()) {
    const at = { call, place: make.place };
    const files = askedFor(state, make.by);
    const isGone = (name: string) => isShown?.(name, a.callId, make.place) === true;
    const after = IS_GIT.test(make.by) ? returns.filter((one) => isUndone(one, at)) : [];
    for (const file of files) {
      const isKnown = ownEntry(state.files, file.path) === file && hasLeft(file);
      if (!isKnown || back.gone.has(file)) files.delete(file);
      else if (isGone(inFull(state, file.path))) continue;
      else if (file.gone) {
        const answer = mayReturn(state, history, file, make, at);
        if (answer && after.some((one) => wentBefore(state, history, file, true, one))) continue;
        if (answer) back.gone.set(file, make.place);
        if (answer !== undefined) files.delete(file);
      } else if (TELLS_NAMES.test(make.by)) {
        const { names, isLost } = namesAgain(state, history, file, make, at);
        // It left the move as it was.
        if (names.some(isGone)) continue;
        if (after.some((one) => wentBefore(state, history, file, false, one))) continue;
        const meant = names.filter((name) => isMeant(make, name));
        const known = back.moved.get(file);
        if (meant.length > 0)
          back.moved.set(file, {
            names: [...new Set([...(known?.names ?? []), ...meant])],
            place: known?.place ?? make.place,
            isLost: isLost || known?.isLost === true,
          });
        else if (!make.within && !make.since) files.delete(file);
      } else files.delete(file);
    }
  }
  // The same for a state that was read back, whose files stand in another order.
  const byName = <T>(files: Map<FileState, T>) =>
    new Map([...files].sort(([a], [b]) => (a.path < b.path ? -1 : 1)));
  return { gone: byName(back.gone), moved: byName(back.moved) };
}

/** These can move files back. What Git brings from elsewhere, as with `pull`, is newer. */
const TELLS_NAMES = /^(?:staged|last|stash|pop|other|copy)$/;
const IS_GIT = /^(?:staged|last|stash|pop|other|newer)$/;

const isMeant = ({ within }: MakesAgain, name: string) =>
  !within || within.some((folder) => isWithinFolder(folder, name));

/** The files that went and that no step of this kind was asked about, or was asked in vain. */
function askedFor(state: RunState, by: MakesAgain['by']): Set<FileState> {
  const all = pools.get(state) ?? new Map<string, Pool>();
  pools.set(state, all);
  // Which tool it is matters, and there are few files that a tool makes by itself.
  const isByName = by === 'tool' || by === 'tests';
  const key = isByName ? 'by name' : by;
  const pool = all.get(key) ?? { read: 0, files: new Set() };
  all.set(key, pool);
  const left = filesThatLeft(state);
  for (; pool.read < left.length; pool.read += 1) {
    const file = left[pool.read] as FileState;
    if (!isByName || isRemade(file.path)) pool.files.add(file);
  }
  return pool.files;
}

/** Whether a step may have brought this file back. Absent: it was about others, or came before. */
function mayReturn(
  state: RunState,
  history: History,
  file: FileState,
  make: Ask,
  at: Point,
): boolean | undefined {
  const went = removedAt(state, history, file);
  const { name } = went;
  if (!isBefore(went, at) || !isMeant(make, name)) return undefined;
  if (make.since && isBefore(went, make.since)) return undefined;
  const removed = ownEntry(state.activities, file.lastCallId);
  switch (make.by) {
    case 'tests':
    case 'tool':
      return remakes(make, name) || undefined;
    case 'copy':
      // Of a folder that was moved here before it is known what it holds.
      return make.moves && make.from && namesOf(state, history, make.from, at).length > 0
        ? undefined
        : true;
    case 'build':
      return isRemade(name) || BUILT.test(pathIn(state, name));
    case 'any':
      // An edit tool removes code, and a command often what a generator makes anew. A file that the
      // agent wrote is not made by them.
      return (
        isRemade(name) ||
        (removed?.input.kind === 'command' && !file.made && !history.whole.has(name))
      );
  }
  if (!hasHad(state, history, file, make.by, went)) return false;
  if (!/^(?:staged|last|stash)$/.test(make.by)) return true;
  const kept = isKept(history, name, { ...went, isStaged: isRemovalStaged(state, file) }, at);
  return !(make.by === 'staged' ? kept.isStaged : kept.commit);
}

/** The names under which a step of Git may have put a moved file again. */
function namesAgain(
  state: RunState,
  history: History,
  file: FileState,
  { by, takesNew, from, moves, since }: Ask,
  at: Point,
) {
  let names: string[] = [];
  if (by === 'copy') {
    // It lies in that folder now.
    if (from && isBelow(from, inFull(state, file.path)))
      names = namesOf(state, history, file.path, at).map((move) => move.from);
    return { names, isLost: moves === true };
  }
  let isLost = by === 'other' || takesNew === true;
  const isAny = by === 'other' || by === 'pop';
  for (const [n, move] of namesOf(state, history, file.path, at).entries()) {
    if (since && isBefore(move, since)) break;
    const kept = isKept(history, move.from, move, at);
    if (!isAny && (by === 'staged' ? kept.isStaged : kept.commit)) break;
    if (!hasHad(state, history, file, by, { ...move, name: move.from })) break;
    // Git takes away what it knows, and a file that only was moved it does not know.
    if (n === 0 && by !== 'pop') isLost ||= kept.isStaged;
    names = isAny ? [...names, move.from] : [move.from];
  }
  return { names, isLost };
}

/**
 * Leaves out a `git stash` that a later `pop` has undone. What a stash of an earlier call brought back
 * goes again.
 */
function withoutStashes(
  state: RunState,
  history: History,
  a: Activity,
  makes: readonly MakesAgain[],
  hasPassed: (place: number) => boolean,
): readonly Ask[] {
  const { git, order } = history;
  let left: readonly Ask[] = makes;
  for (const pop of makes) {
    if (pop.by !== 'pop') continue;
    const at = { call: order.get(a.callId) ?? 0, place: pop.place };
    let dropped = 0;
    const stash = git.findLast(({ does, ...step }) => {
      if (!isBefore(step, at)) return false;
      if (does === 'drops the stash') dropped += 1;
      if (does !== 'stashes') return false;
      dropped -= 1;
      return dropped < 0;
    });
    if (!stash) continue;
    const isSure = hasPassed(pop.place);
    const since = { call: stash.call, place: stash.place };
    const its = { since, ...(stash.within ? { within: [...stash.within] } : {}) };
    left = left
      .filter((one) => !(isSure && stash.by === a && one.place === stash.place))
      .map((one) => (one === pop ? { ...one, ...its } : one));
    if (!isSure) continue;
    // What a step before the stash may have brought back lay in the stash.
    const all = madeBy(state, stash.by);
    const before = all.filter(({ place }) => place < stash.place);
    const hasNames = before.some(({ by }) => TELLS_NAMES.test(by));
    goneAgain(state, stash.by, (file, what) =>
      what === AGAIN
        ? before.some((make) => mayReturn(state, history, file, make, { ...stash, ...make }))
        : hasNames,
    );
    if (!hasNames)
      dropOldNames(
        state,
        stash.by,
        all.filter(({ place }) => place === stash.place),
      );
  }
  return left;
}

/** What a note says that a step may have brought a file back, or have put it under its old name. */
export const AGAIN = 'a later command';
export const ELSEWHERE = 'a later step of Git';

/**
 * What is noted of a file that may have gone since its last change. A note of `AGAIN` says more: that
 * change removed it, and a later step may have brought it back.
 */
export function fateOf(
  { unreadChanges = [] }: RunState,
  { path, lastChangeSeq }: FileState,
): UnreadChange | undefined {
  const notes = unreadChanges.filter(
    (one) => one.goes && one.path === path && one.seq >= lastChangeSeq,
  );
  return notes.find(({ what }) => what === AGAIN) ?? notes.at(-1);
}

/** What is noted when nobody knows into which folder one was moved. Its files are told as gone. */
export const MOVED_FOLDER = 'a command that moved a folder';
export const wentWithFolder = (
  { files, unreadChanges = [] }: RunState,
  { path, lastCallId, lastChangePlace }: FileState,
): UnreadChange | undefined =>
  ownEntry(files, path)?.gone
    ? unreadChanges.find(
        ({ what, callId, place }) =>
          what === MOVED_FOLDER && callId === lastCallId && place === lastChangePlace,
      )
    : undefined;

/** Takes back that steps of a call may have brought files back, but for those that still may have. */
export const goneAgain = (
  state: RunState,
  a: Activity,
  isStill: (file: FileState, what: string) => boolean = () => false,
): void => {
  takeBack(
    state,
    ({ callId, what }, file) => callId === a.callId && !(file && isStill(file, what)),
  );
};

/** It says whether a check can count again, because a file that was made here is gone. */
function takeBack(
  state: RunState,
  isWrong: (note: UnreadChange, file: FileState | undefined) => boolean,
): boolean {
  const all = state.unreadChanges ?? [];
  const wrong = new Set<UnreadChange>();
  let isLess = false;
  for (const note of all) {
    const { path = '', what, seq } = note;
    if (what !== AGAIN && what !== ELSEWHERE) continue;
    const file = ownEntry(state.files, path);
    if (!isWrong(note, file)) continue;
    wrong.add(note);
    if (!file || file.lastChangeSeq > seq) continue;
    if (what === AGAIN) {
      file.gone = true;
      if (!file.kinds.includes('delete')) file.kinds.push('delete');
      if (file.made) isLess = true;
    }
    noteLeft(state, file);
  }
  if (isLess) forgetEdits(state);
  if (wrong.size > 0) state.unreadChanges = all.filter((one) => !wrong.has(one));
  return isLess;
}

export const madeBy = (state: RunState, a: Activity): readonly MakesAgain[] =>
  (a.writes ?? readAgain(a, state))?.makes ?? [];

/**
 * Drops the old names under which these steps of a call may have put files again, or those that
 * `isWrong` tells. It gives them.
 */
export function dropOldNames(
  state: RunState,
  a: Activity,
  makes = madeBy(state, a),
  isWrong: (name: string) => boolean = () => true,
): Set<string> {
  const dropped = new Set<string>();
  const places = new Set(makes.flatMap(({ by, place }) => (TELLS_NAMES.test(by) ? [place] : [])));
  if (places.size === 0) return dropped;
  const { moved } = historyOf(state, a);
  for (const { path, inferred, changeCount, lastCallId, lastChangePlace = 0 } of Object.values(
    state.files,
  )) {
    // Another row of that step was there before, has a new name, or is one that the step names.
    if (!inferred || changeCount > 1 || lastCallId !== a.callId || !places.has(lastChangePlace))
      continue;
    const name = inFull(state, path);
    if (!outerNames(name).some((one) => moved.has(one))) continue;
    const isIt = ({ path, place }: CommandWrite) =>
      place === lastChangePlace && inFull(state, path) === name;
    if (a.writes?.files.some(isIt)) continue;
    if (!isWrong(name)) continue;
    dropped.add(path);
    delete state.files[path];
    state.counters.filesChanged -= 1;
    for (const turn of state.turns)
      turn.filesTouched = turn.filesTouched.filter((name) => name !== path);
  }
  return dropped;
}

/** Takes back that a file is gone. */
export function isThere(state: RunState, file: FileState): void {
  delete file.gone;
  dropKind(file, 'delete');
  if (!file.made) return;
  // A file that was made here and went was not counted.
  forgetEdits(state);
  outdateRuns(state, file);
}

const rootOf = ({ worktree, repoRoot, cwd }: RunState) => worktree?.root ?? repoRoot ?? cwd;

type Lines = Partial<Record<Shows['how'], RegExp>>;
/** What Git prints of a file that is not there, by the kind of its step. */
const GONE: Lines = {
  kept: /^ delete mode \d+ (.+)$/,
  merged: /^ delete mode \d+ (.+)$/,
  switched: /^D\t(.+)$/,
  now: /^(?:\tdeleted: +| D |D[ D] )(.+)$/,
  compared: /^(?: delete mode \d+ |D\t)(.+)$/,
};
/** And of one that is. */
const THERE: Lines = {
  merged: /^ create mode \d+ (.+)$/,
  switched: /^[MA]\t(.+)$/,
  now: /^(?:\t(?:modified|new file): +|[ MATRC][MT] |[MATRC] {2}|\?\? |\t(?![^:]*: ))(.+)$/,
  compared: /^(?: create mode \d+ |[MA]\t)(.+)$/,
};
/** A name that Git does not have any more can still be there. */
const UNKNOWN = /^(?:\?\? |\t)([^:]+)$/;
/** A line of `ls`, and one of `ls -l`. */
const LISTED = /^(?:-[rwxsStT-]{9}\S*\s.*\d\s)?(.+)$/;
/** They print no names of files, but for what they complain of. */
const PRINTS_NO_NAMES =
  /^(?:|=|cd|rm|mv|cp|mkdir|rmdir|touch|unlink|true|git (?:add|rm|mv|checkout|restore|switch|reset|commit|stash|clean|status))$/;
/** Behind `|` they print what the step before them did. */
const PASSES_ON = /^(?:head|tail|grep|sort)$/;

/** Whether Git showed a file of this whole name as gone behind this place of a call. */
export type IsShown = (name: string, callId: string, place: number) => boolean;
interface Shown {
  isGone: IsShown | undefined;
  /** The files that a step showed where they are, each with its place. */
  there: Array<{ name: string; place: number }>;
}

/** What the steps of a call showed of files. */
export function whatIsShown(
  state: RunState,
  a: Activity,
  { shows = [], steps = [] }: Pick<CommandWrites, 'shows' | 'steps'>,
  printed: string,
  hasPassed: (place: number) => boolean,
): Shown {
  if (shows.length === 0) return { isGone: undefined, there: [] };
  const root = rootOf(state);
  const lines = printed.split('\n');
  const unknown = lines.flatMap((line) => UNKNOWN.exec(line)?.[1]?.replace(/\/$/, '') ?? []);
  const times = new Map<string, number>();
  for (const line of lines) times.set(line, (times.get(line) ?? 0) + 1);
  /** The files that lines of these kinds name, each with the steps that printed them. */
  const read = (kinds: Lines, isMeant: (name: string) => boolean = () => true) => {
    const found = new Map<string, Shows[]>();
    for (const [line, n] of times) {
      const by = new Map<string, Shows[]>();
      const can = shows.filter(({ how }) => kinds[how]?.test(line));
      // A list of what was, or of another project, has the same words.
      if (can.some((one) => one.how === 'compared' || !isWithinFolder(root, one.folder))) continue;
      for (const one of can) {
        // Git writes a name with other signs in quotes.
        const name = kinds[one.how]?.exec(line)?.[1]?.replace(/^"([^"\\]*)"$/, '$1');
        const path = name && isMeant(name) && resolveFolder(one.fromHere ? one.folder : root, name);
        if (path) by.set(path, [...(by.get(path) ?? []), one]);
      }
      // Each time that it stands there another step printed it, and the first ones that can are enough.
      for (const [path, all] of by)
        found.set(path, [...(found.get(path) ?? []), ...all.slice(0, n)]);
    }
    return found;
  };
  const gone = read(GONE, (name) => !unknown.some((known) => isWithinFolder(known, name)));
  const there = [...read(THERE)].flatMap(([name, by]) =>
    gone.has(name) ? [] : by.map(({ place }) => ({ name, place })),
  );
  for (const { how, folder, files = [], place } of shows) {
    if (how === 'read' && hasPassed(place)) there.push(...files.map((name) => ({ name, place })));
    const isAlone = steps.every(
      (step) =>
        step.place === place ||
        PRINTS_NO_NAMES.test(step.program) ||
        (step.joint === '|' && PASSES_ON.test(step.program)),
    );
    if (how !== 'listed' || !isAlone) continue;
    for (const line of times.keys()) {
      const name = resolveFolder(folder, LISTED.exec(line)?.[1] ?? '');
      if (name) there.push({ name, place });
    }
  }
  return { isGone: gone.size > 0 ? isGoneBy(state, a, gone) : undefined, there };
}

function isGoneBy(state: RunState, a: Activity, gone: Map<string, Shows[]>): IsShown {
  const { order, index } = historyOf(state, a);
  const pointOf = (callId: string, place: number) => ({ call: order.get(callId) ?? 0, place });
  return (name, callId, place) =>
    (gone.get(name) ?? []).some((by) => {
      const [then, at] = [pointOf(callId, place), pointOf(a.callId, by.place)];
      if (isBefore(at, then)) return false;
      // A commit holds what was staged for it, and the file can have come back after that.
      return (
        by.how !== 'kept' ||
        index.some(
          ({ does, within, ...step }) =>
            does === 'stages' &&
            isBefore(then, step) &&
            !isBefore(at, step) &&
            (!within || within.some((folder) => isWithinFolder(folder, name))),
        )
      );
    });
}

/** Takes back what steps before this one may have brought back, and Git showed as gone. */
export function settle(state: RunState, isShown: IsShown): void {
  let isLess = takeBack(
    state,
    ({ what, path = '', callId, place }) =>
      what === AGAIN && isShown(inFull(state, path), callId, place),
  );
  for (const { path, inferred, lastCallId, lastChangePlace = 0 } of Object.values(state.files)) {
    const by = inferred && ownEntry(state.activities, lastCallId);
    const name = inFull(state, path);
    if (!by || !isShown(name, lastCallId, lastChangePlace)) continue;
    if (dropOldNames(state, by, madeBy(state, by), (one) => one === name).size > 0) isLess = true;
  }
  if (isLess) judgeRunsAgain(state);
}

/** Takes back that these files went, or may have gone, before a step that showed them. */
export function settleThere(state: RunState, a: Activity, { there }: Shown): void {
  const { order } = historyOf(state, a);
  const call = order.get(a.callId) ?? 0;
  let isMore = false;
  for (const { name, place } of there) {
    const file = ownEntry(state.files, knownName(state, name));
    if (!file) continue;
    const isBeforeIt = (callId: string, at: number | undefined) =>
      isBefore({ call: order.get(callId) ?? 0, place: at ?? Infinity }, { call, place });
    const isOver = ({ goes, path, callId, place }: UnreadChange) =>
      goes === true && path === file.path && isBeforeIt(callId, place);
    const wasGone = file.gone && isBeforeIt(file.lastCallId, file.lastChangePlace);
    if (wasGone) isThere(state, file);
    else if (!state.unreadChanges?.some(isOver)) continue;
    state.unreadChanges = state.unreadChanges?.filter((one) => !isOver(one));
    isMore = true;
  }
  if (isMore) judgeRunsAgain(state);
}
