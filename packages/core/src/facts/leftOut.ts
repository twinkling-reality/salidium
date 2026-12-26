import type { FileState, RunState } from '../state/runState.ts';
import { resolveFolder } from '../verification/folders.ts';
import { putBack } from './putBack.ts';
import { type Change, followed, stagingIn, type TellsOf, type Way } from './staged.ts';
import type { Work } from './today.ts';
import { isApart, pathIn } from './trees.ts';

// Which changes no commit of a session has. `git commit -a` leaves out what is new, and `git add` all
// that it does not name.

/**
 * Behind the line of a commit Git says how many files it has. The state keeps the first words of what
 * was printed, and they stand in one line.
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
  if (!isTracked) return open.some(({ isGuess }) => !isGuess);
  if (open.some(({ isGuess }) => isGuess)) return false;
  const lines = open.map(({ more }) => more ?? Number.NaN);
  const sum = lines.reduce((all, more) => all + more, 0);
  return open.length === 1 || (!Number.isNaN(sum) && sum !== 0);
}

/** What the commits of a session do not have, each as a number of files. */
interface NotCommitted {
  /** Their last change came before the last commit. `least`: of others that is not known. */
  left?: { files: number; least?: true };
  /** New files that a commit has and that were deleted after the last one. */
  went?: number;
  /** The same, when nothing proves that a commit has them. */
  mayHaveGone?: number;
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
  const { sure, passing, perhaps, unread, changes, from, naming, fates, folder } = work;
  const { commits, made = commits, hasAmended, unsure = [] } = state.git;
  const own = made.filter((one) => !isApart(state, folder, one.folder));
  if (!own.length || hasAmended || unsure.some(({ what }) => what === 'commit')) return {};

  const calls = new Set(own.map(({ callId = '' }) => callId));
  const steps = stagingIn(state, told, root).filter((one) => !one.takes || calls.has(one.callId));
  const inCalls = Map.groupBy(
    steps.filter((one) => one.takes),
    ({ callId }) => callId,
  );
  // A commit that the words do not show can have taken any file.
  if (inCalls.size < calls.size) return {};
  const sizes = [...inCalls].flatMap(([callId, all]) => {
    const printed = [...(told(callId)?.output ?? '').matchAll(SIZE)];
    return all.map((_, i) => (printed.length === all.length ? Number(printed[i]?.[1]) : undefined));
  });

  const changesOf = (file: FileState): Counted[] => {
    const name = pathIn(state, file.path);
    const list = changes.get(name) ?? [];
    const takers = new Set(fates.takers(file));
    const recorded = new Set([...list.map(({ callId }) => callId), ...takers]);
    const guesses = (naming.get(name) ?? []).filter((callId) => !recorded.has(callId));
    // Of one that only words tell the last change is all that is known.
    const all = recorded.size ? [...recorded, ...guesses] : [file.lastCallId];
    return [...new Set(all)].map((callId) => {
      const { seqCompleted, seqCalled = 0 } = state.activities[callId] ?? {};
      const its = list.filter((one) => one.callId === callId).map(({ change }) => change);
      const isKnown = its.length && !its.some((one) => one.linesUnknown || one.linesRemovedUnknown);
      return {
        callId,
        seq: seqCompleted ?? seqCalled,
        // Where in a command it changed is known of the last change alone.
        place: callId === file.lastCallId ? (file.lastChangePlace ?? -1) : -1,
        isGuess: !recorded.has(callId),
        takes: takers.has(callId) || its.at(-1)?.change === 'delete',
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
  const left = [...sure, ...passing].filter((file) => {
    const way = ways.get(file);
    if (!way) return false;
    const { open, taken, isTracked, isLater } = way;
    const isPassing = goneAgain.has(file);
    // Of a new file that is gone again nothing is missing, unless a commit has it.
    if (isPassing && !(isTracked && open.length)) return false;
    const since = isPassing ? taken.at(-1) : (open[0]?.next ?? taken.at(-1));
    const isProven = (since ?? 0) > lastWrong;
    if (isLater) {
      if (isPassing && isProven) went += 1;
      else if (isPassing) mayHaveGone += 1;
      return false;
    }
    if (open.length && isProven && !fates.back.has(file.path) && differs(way, !!file.gone))
      return true;
    isLeast ||= open.length > 0 || !isProven;
    return false;
  });
  // No commit holds them, so more steps of Git can have put them back than those that `fates` has.
  const back = putBack(
    { ...state, git: { ...state.git, commits: [], made: [] } },
    left,
    unread,
    told,
  ).size;
  const files = left.length - back;
  return {
    ...(files ? { left: { files, ...(isLeast || back ? { least: true } : {}) } } : {}),
    ...(went ? { went } : {}),
    ...(mayHaveGone ? { mayHaveGone } : {}),
  };
}
