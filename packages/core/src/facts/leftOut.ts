import type { LeftOut } from '@salidium/protocol';
import type { FileState, RunState } from '../state/runState.ts';
import { resolveFolder } from '../verification/folders.ts';
import { nameOf, type Work } from './filesOf.ts';
import { isReadHere } from './putBack.ts';
import {
  type Change,
  followed,
  inOrder,
  isBefore,
  type Spot,
  type Staging,
  stagingIn,
  type TellsOf,
  unreadAt,
  type Way,
} from './staged.ts';
import { wentOn } from './told.ts';
import { isApart, namedOf, pathIn } from './trees.ts';

// Which changes no commit of a session has. `git commit -a` leaves out what is new, and `git add` all
// that it does not name.

/** What Git prints of a commit that it made. */
const isMade = (output = '') => /(?:^|\s)\[[^\]\n]+ [0-9a-f]{7,40}\] /.test(output);
/**
 * Behind that it says how many files the commit has. The state keeps the first words of what was
 * printed, and they stand in one line.
 */
const SIZE =
  /(?:^|\s)\[[^\]]+ [0-9a-f]{7,40}\] [\s\S]*?\b(\d+) files? changed, \d+ (?:insertion|deletion)/g;

/** A change of a file, with so many lines more than before. Undefined: nobody knows. */
interface Counted extends Change {
  more: number | undefined;
}

/**
 * Whether these changes made another file of it. A file that is as it was before has as many lines as
 * before, so only the sum of all changes proves that it is not.
 */
function differs({ open, isTracked }: Way<Counted>, isGone: boolean): boolean {
  if (isGone) return isTracked;
  if (!isTracked) return true;
  if (open.some(({ isGuess }) => isGuess)) return false;
  const lines = open.map(({ more }) => more ?? Number.NaN);
  const sum = lines.reduce((all, more) => all + more, 0);
  return open.length === 1 || (!Number.isNaN(sum) && sum !== 0);
}

/**
 * The calls of which nobody can tell what they did. `git`: it can have staged, committed or put back
 * any file. `scripts`: nothing points to Git. `commits`: the calls of the commits here, and `read`:
 * those whose words show a commit.
 */
function unreadIn(
  state: RunState,
  { unseen }: Work,
  told: TellsOf,
  commits: ReadonlySet<string>,
  read: ReadonlySet<string>,
): { git: Staging[]; scripts: Array<Spot & { words: string }> } {
  const { commits: last, made = last, unsure = [] } = state.git;
  const known = new Set(made.map(({ callId }) => callId));
  const writers = Map.groupBy(
    unseen.filter(({ what }) => !isReadHere(what)),
    ({ callId }) => callId,
  );
  const unread = new Set([
    ...unsure.flatMap(({ what, callId }) => (what === 'commit' ? [callId] : [])),
    ...[...commits].filter((callId) => !read.has(callId)),
  ]);
  const git: Staging[] = [];
  const scripts: Array<Spot & { words: string }> = [];
  for (const call of Object.values(state.activities)) {
    const { callId, result, seqCompleted } = call;
    const by = writers.get(callId);
    const mayCommit = seqCompleted === undefined ? read.has(callId) : isMade(told(callId)?.output);
    const isGit = unread.has(callId) || (mayCommit && !known.has(callId));
    if (!isGit && !by) continue;
    // One that still ran when its call came back can do it at any time since.
    const isOver = result && !(result.kind === 'command' && wentOn(result));
    const spot = { ...unreadAt(call), ...(isOver ? {} : { seq: Number.POSITIVE_INFINITY }) };
    if (isGit || by?.some(({ what }) => what.startsWith('git '))) git.push(spot);
    else scripts.push({ ...spot, words: told(callId)?.command ?? '' });
  }
  return { git, scripts };
}

/** What the commits of a session do not have. */
interface NotCommitted {
  /** Files whose last change came before the last commit. */
  left?: LeftOut;
  /** So many new files that a commit has and that were deleted after the last one. */
  went?: number;
  /** The same, when nothing proves that a commit has them. */
  mayHaveGone?: number;
  /** Where in its command the last commit stands. */
  place?: number;
}

/**
 * The words of the commands say which files each commit takes, and the number that Git prints proves
 * that nobody staged another one.
 */
export function notCommitted(
  state: RunState,
  work: Work,
  told: TellsOf,
  root: string,
): NotCommitted {
  const { sure, passing, perhaps, changes, from, fates, folder } = work;
  const { commits, made = commits } = state.git;
  const calls = new Set(
    made.filter((one) => !isApart(state, folder, one.folder)).map(({ callId = '' }) => callId),
  );
  if (!calls.size) return {};

  const all = stagingIn(state, told, root);
  const read = new Set(all.flatMap(({ takes, callId }) => (takes ? [callId] : [])));
  const { git, scripts } = unreadIn(state, work, told, calls, read);
  const own = all.filter(({ takes, callId }) => !takes || calls.has(callId));
  const steps = [...own, ...git].sort(inOrder);
  const inCalls = Map.groupBy(
    steps.filter(({ takes }) => takes),
    ({ callId }) => callId,
  );
  const sizes = [...inCalls].flatMap(([callId, all]) => {
    const printed = [...(told(callId)?.output ?? '').matchAll(SIZE)];
    return all.map((_, i) => (printed.length === all.length ? Number(printed[i]?.[1]) : undefined));
  });

  const changesOf = (file: FileState): Counted[] => {
    const name = pathIn(state, file.path);
    const list = changes.get(name) ?? [];
    const takers = new Set(fates.takers(file));
    const recorded = new Set([...list.map(({ callId }) => callId), ...takers]);
    return [...new Set([...recorded, ...fates.writers(file)])].flatMap((callId) => {
      const { seqCompleted, seqCalled = 0 } = state.activities[callId] ?? {};
      const its = list.filter((one) => one.callId === callId).map(({ change }) => change);
      const isKnown = its.length && !its.some((one) => one.linesUnknown || one.linesRemovedUnknown);
      // It wrote the file again as it was.
      const isSame = its.every(
        (one) => one.change === 'update' && !one.linesAdded && !one.linesRemoved,
      );
      if (isKnown && isSame) return [];
      return {
        callId,
        seq: seqCompleted ?? seqCalled,
        // Where in a command it changed is known of the last change alone.
        place: callId === file.lastCallId ? (file.lastChangePlace ?? -1) : -1,
        isGuess: !recorded.has(callId),
        takes: takers.has(callId),
        more: isKnown
          ? its.reduce((sum, one) => sum + one.linesAdded - one.linesRemoved, 0)
          : undefined,
      };
    });
  };
  const ways = new Map(
    [...sure, ...passing, ...perhaps].map((file) => {
      const path = resolveFolder(null, file.path) ?? file.path;
      const isNew = file.made === true || from.has(pathIn(state, file.path));
      return [file, followed(path, isNew, changesOf(file), steps)];
    }),
  );
  const count = sizes.map(() => 0);
  for (const { taken } of ways.values()) for (const n of taken) count[n] = (count[n] ?? 0) + 1;
  const lastWrong = sizes.findLastIndex((size, n) => size !== count[n]);

  let [isLeast, went, mayHaveGone] = [false, 0, 0];
  const goneAgain = new Set(passing);
  const [known, doubted]: [FileState[], FileState[]] = [[], []];
  for (const [file, way] of ways) {
    const isPassing = goneAgain.has(file);
    // Of a new file that is gone again nothing is missing, unless a commit has it.
    if (isPassing && !(way.isTracked && way.open.length)) continue;
    const [first] = way.open;
    const since = isPassing ? way.taken.at(-1) : (first?.next ?? way.taken.at(-1));
    // A script that has the name of the file in its words did something with it.
    const name = nameOf(file.path);
    const isNamed = () =>
      first !== undefined &&
      scripts.some((one) => isBefore(first, one) && one.words.includes(name));
    // The scripts come last: a long session has thousands of files and as many scripts.
    const isProven = (since ?? 0) > lastWrong && !way.isUnsure && !way.isReopened && !isNamed();
    if (way.isLater) {
      if (isPassing && isProven) went += 1;
      else if (isPassing) mayHaveGone += 1;
    } else if (
      first &&
      !file.inferred &&
      isProven &&
      !fates.back.has(file.path) &&
      differs(way, !!file.gone)
    )
      (scripts.some((one) => isBefore(first, one)) ? doubted : known).push(file);
    else isLeast ||= !!first || !isProven;
  }
  isLeast ||= doubted.length > 0;
  const named = namedOf(state, known.length ? known : doubted);
  const place = [...inCalls.values()].at(-1)?.at(-1)?.place;
  const least = isLeast ? ({ least: true } as const) : {};
  const marks = known.length ? least : ({ perhaps: true } as const);
  return {
    ...(place === undefined ? {} : { place }),
    ...(named ? { left: { ...named, ...marks } } : {}),
    ...(went ? { went } : {}),
    ...(mayHaveGone ? { mayHaveGone } : {}),
  };
}
