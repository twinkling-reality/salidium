import type { FileState, RunState } from '../state/runState.ts';
import { resolveFolder } from '../verification/folders.ts';
import { putBack } from './putBack.ts';
import { inOrder, type Spot, type Staging, stagingIn, type TellsOf } from './staged.ts';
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

/** What a call did to a file. */
interface Change extends Spot {
  /** Only its words name the file, so it may have left it as it was. */
  isGuess: boolean;
  /** It removed the file. */
  takes: boolean;
  /** The file has so many lines more after it. Undefined: nobody knows. */
  more: number | undefined;
}

/** What the words of the commands say of a file: which commits have it, and what none of them has. */
interface Way {
  /** The commits that took it, by their number. */
  taken: number[];
  /** The changes that no commit took, each with the number of the first one that could. */
  open: Array<Change & { next: number }>;
  /** Git knows the file after the last commit. */
  isTracked: boolean;
  /** It changed for sure after the last commit. */
  isLater: boolean;
}

const isStep = (one: Change | Staging): one is Staging => 'isMeant' in one;

/** Follows a file from step to step. */
function followed(
  path: string,
  isNew: boolean,
  changes: readonly Change[],
  steps: readonly Staging[],
): Way {
  let [isTracked, isLater, n] = [!isNew, false, 0];
  let [staged, unstaged]: [Way['open'], Way['open']] = [[], []];
  const taken: number[] = [];
  const own = steps.filter((one) => one.takes || one.isMeant(path));
  for (const step of [...changes, ...own].sort(inOrder)) {
    if (!isStep(step)) {
      unstaged.push({ ...step, next: n });
      isLater ||= !step.isGuess;
    } else if (!step.takes) {
      const all = [...staged, ...unstaged];
      [staged, unstaged] = step.isKnown ? [all, []] : [[], all];
    } else {
      // One that names files takes those as they are, and leaves what else is staged.
      const isWhole = step.takes === 'named' ? step.isMeant(path) : step.takes === 'all';
      const its = step.takes === 'named' && !isWhole ? [] : staged;
      const more = isWhole && (isTracked || its.length > 0) ? unstaged : [];
      const last = [...its, ...more].at(-1);
      if (last) {
        taken.push(n);
        isTracked = !last.takes;
        if (its.length) staged = [];
        if (more.length) unstaged = [];
      }
      isLater = false;
      n += 1;
    }
  }
  return { taken, open: [...staged, ...unstaged], isTracked, isLater };
}

/**
 * Whether these changes made another file of it. A file that is as it was before has as many lines as
 * before, so only the sum of all changes proves that it is not.
 */
function differs({ open, isTracked }: Way, isGone: boolean): boolean {
  if (isGone) return isTracked;
  if (!isTracked) return open.some(({ isGuess }) => !isGuess);
  if (open.some(({ isGuess }) => isGuess)) return false;
  const lines = open.map(({ more }) => more ?? Number.NaN);
  const sum = lines.reduce((all, more) => all + more, 0);
  return open.length === 1 || (!Number.isNaN(sum) && sum !== 0);
}

/**
 * So many changed files whose last change came before the last commit and is in none. The words of
 * the commands say which files each commit takes, and the number that Git prints proves that nobody
 * staged another one. `least`: of others that is not known.
 */
export function leftOut(
  state: RunState,
  work: Work,
  told: TellsOf,
  root: string,
): { files: number; least?: true } | undefined {
  const { sure, passing, perhaps, unread, changes, from, naming, fates, folder } = work;
  const { commits, made = commits, hasAmended, unsure = [] } = state.git;
  const own = made.filter((one) => !isApart(state, folder, one.folder));
  if (!own.length || hasAmended || unsure.some(({ what }) => what === 'commit')) return undefined;

  const calls = new Set(own.map(({ callId = '' }) => callId));
  const steps = stagingIn(state, told, root).filter((one) => !one.takes || calls.has(one.callId));
  const inCalls = Map.groupBy(
    steps.filter((one) => one.takes),
    ({ callId }) => callId,
  );
  // A commit that the words do not show can have taken any file.
  if (inCalls.size < calls.size) return undefined;
  const sizes = [...inCalls].flatMap(([callId, all]) => {
    const printed = [...(told(callId)?.output ?? '').matchAll(SIZE)];
    return all.map((_, i) => (printed.length === all.length ? Number(printed[i]?.[1]) : undefined));
  });

  const changesOf = (file: FileState): Change[] => {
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

  let isLeast = false;
  const left = sure.filter((file) => {
    const way = ways.get(file);
    if (!way || way.isLater) return false;
    const { open, taken } = way;
    const isProven = (open[0]?.next ?? taken.at(-1) ?? 0) > lastWrong;
    if (open.length && isProven && !fates.back.has(file.path) && differs(way, !!file.gone))
      return true;
    isLeast ||= open.length > 0 || !isProven;
    return false;
  });
  if (!left.length) return undefined;
  // No commit holds them, so more steps of Git can have put them back than those that `fates` has.
  const back = putBack(
    { ...state, git: { ...state.git, commits: [], made: [] } },
    left,
    unread,
    told,
  ).size;
  const files = left.length - back;
  return files ? { files, ...(isLeast || back ? { least: true } : {}) } : undefined;
}
