import { type CommandStep, commandWrites } from '../shell/commandWrites.ts';
import type { Activity, RunState } from '../state/runState.ts';
import { isWithinFolder } from '../verification/folders.ts';
import { folderOf, has, isPath, LAST, LONGEST, namesIn, reachOf, STAGED } from './gitWords.ts';
import { isCut } from './told.ts';

// Which new files Git knows, and what a commit takes. A step like `git stash` takes a new file away
// once it was staged, and leaves it where it is before.

/** A command as far as it is recorded, and what it printed. */
export type TellsOf = (callId: string) => { command: string; output: string } | undefined;

/** A place in the record: a call, and in its command a step. */
export interface Spot {
  callId: string;
  seq: number;
  place: number;
}
export const isBefore = (a: Spot, b: Spot): boolean =>
  a.callId === b.callId ? a.place < b.place : a.seq < b.seq;
export const inOrder = (a: Spot, b: Spot): number => (isBefore(a, b) ? -1 : isBefore(b, a) ? 1 : 0);

/** What a step tells Git of the files that it names. Without names it means all. */
interface Tells {
  /** Git has them from then on as they are, or does not have them any more. */
  isKnown?: boolean;
  names: readonly string[];
  /** It is a commit, of what is staged, or also of all changes to files that Git knows, or of these. */
  takes?: 'staged' | 'all' | 'named';
  /** It leaves out what Git does not know. */
  isUpdate?: true;
  /** An earlier commit is the last one from then on. */
  goesBack?: true;
  /** Nobody can tell from its words which files it stages or commits. */
  isUnread?: true;
}

const UNREAD: Tells = { names: [], isUnread: true };

function add(words: readonly string[]): Tells | undefined {
  if (has(words, /^(?:-n|--dry-run)$/)) return undefined;
  if (has(words, /^(?:-[a-zA-Z]*[Neip]|--(?:intent-to-add|edit|interactive|patch))$/))
    return UNREAD;
  const isUpdate = has(words, /^(?:-[a-zA-Z]*u|--update)$/);
  return { isKnown: true, names: namesIn(words), ...(isUpdate ? { isUpdate } : {}) };
}

/** Behind these stands a message, a file with one, a person or a date. */
const VALUED =
  /^(?:-[a-zA-Z]*[mFCct]|--(?:message|file|author|date|template|reuse-message|fixup))$/;

function commit(words: readonly string[]): Tells | undefined {
  if (has(words, /^--dry-run$/)) return undefined;
  const own = words.filter((_, n) => !VALUED.test(words[n - 1] ?? ''));
  const names = namesIn(own);
  const isAll = has(own, /^(?:-[b-ln-zA-Z]*a[a-zA-Z]*|--all)$/);
  const takes = names.length ? 'named' : isAll ? 'all' : 'staged';
  // Then it takes a part of a file, or what is staged beside the files that it names.
  const isUnread = has(own, /^(?:-[b-ln-zA-Z]*[ip][a-zA-Z]*|--(?:include|interactive|patch))$/);
  return { names, takes, ...(isUnread ? { isUnread } : {}) };
}

/** By the words behind the name of the command. */
const TELLS: Record<string, (words: readonly string[]) => Tells | undefined> = {
  add,
  stage: add,
  commit,
  reset(words) {
    const all = namesIn(words);
    const names = all.filter(isPath);
    // The first name can be a commit.
    const goesBack = !names.length && all[0] !== undefined && !LAST.test(all[0]);
    const isStaged = has(words, /^--(?:hard|soft|keep|merge)$/);
    return isStaged && !goesBack
      ? undefined
      : { names, ...(isStaged ? {} : { isKnown: false }), ...(goesBack ? { goesBack } : {}) };
  },
  restore: (words) =>
    has(words, STAGED) ? { isKnown: false, names: namesIn(words, '-s', '--source') } : undefined,
  rm: (words) => ({ isKnown: !has(words, /^--cached$/), names: namesIn(words) }),
  mv: (words) => ({ isKnown: true, names: namesIn(words) }),
};

/** These put back the files that they name, unless they make a branch. */
const PUTS_BACK = /^(?:checkout|clean|restore|switch)$/;

/** Names that Git reads itself: from a file, or as a pattern. */
const READ_BY_GIT = /^(?::|--pathspec-from-file)/;

/** Whether a word that the shell puts in is no message, so it can be a file. */
const isOpen = (verb: string, words: readonly string[]) =>
  verb !== 'commit' ||
  !words.some((word, n) => VALUED.test(word) && !/^[^-]/.test(words[n + 1] ?? ''));

/** They run what stands in their words or comes in. */
const RUNS_OTHERS = /^(?:xargs|find|parallel|eval|(?:ba|da|k|z)?sh)$/;

function tellsOf({ program, words, unknown }: CommandStep): (Tells & { verb: number }) | undefined {
  if (!program.startsWith('git ')) {
    const isGit = words.length === 1 || words.some((word) => /\bgit\b/.test(word));
    return RUNS_OTHERS.test(program) && isGit ? { ...UNREAD, verb: 0 } : undefined;
  }
  const verb = words.indexOf(program.slice('git '.length), 1);
  const [name = '', ...own] = words.slice(verb);
  const isLost = has(own, READ_BY_GIT) || (unknown === true && isOpen(name, own));
  const isBack = isLost && PUTS_BACK.test(name) && !has(own, /^-[bBcC]$/);
  const tells = TELLS[name]?.(own) ?? (isBack ? UNREAD : undefined);
  return tells && { ...tells, ...(isLost ? { isUnread: true } : {}), verb };
}

export interface Staging extends Spot, Omit<Tells, 'names'> {
  at: string;
  isMeant: (path: string) => boolean;
  /** Where it ran. A folder in the project can be a repository of its own. */
  folder?: string;
}

/** A place at which any file can have been staged or committed. */
export const unreadAt = (
  { callId, seqCalled, seqCompleted: seq = seqCalled, endedAt: at = '' }: Activity,
  place = Number.POSITIVE_INFINITY,
): Staging => ({ callId, seq, place, at, isUnread: true, isMeant: () => true });

/** So many commands with Git are read for this, the newest. */
const COMMANDS = 200;
/** With a step that changes the folder the reader hands out the words of all steps. */
const FIRST = 'cd .; ';
/** The path of a file that is written behind a command says in which folder the command ended. */
const END = '/.at';

/**
 * The steps with which Git got to know files, those that took them out again, and its commits, in
 * their order.
 */
export function stagingIn(state: RunState, told: TellsOf, root: string): Staging[] {
  const calls = Object.values(state.activities).flatMap((call) => {
    const { command } = (call.input.kind === 'command' && told(call.callId)) || {};
    return command && (command.includes('git') || isCut(command)) ? [{ call, command }] : [];
  });
  const steps = calls.slice(-COMMANDS).flatMap(({ call, command }) => {
    const from = (call.input.kind === 'command' ? call.input.cwd : undefined) ?? state.cwd;
    const isLong = command.length > LONGEST || isCut(command);
    const read = isLong ? undefined : commandWrites(`${FIRST}${command}\n\ntouch .${END}`, from);
    if (!read?.steps) return [unreadAt(call)];
    const end = read.files.at(-1)?.path;
    const here = end?.endsWith(END) ? end.slice(0, -END.length) : from;
    const { callId, seqCalled, seqCompleted: seq = seqCalled, endedAt: at = '', status } = call;
    // Of a command that failed the last step did, and then nothing was staged. Behind it is END.
    const last = status === 'failed' && read.steps.filter(({ program }) => program).at(-2);
    return read.steps.flatMap((step) => {
      const tells = step === last ? undefined : tellsOf(step);
      if (!tells) return [];
      const place = step.place - FIRST.length;
      const folder = folderOf(step.words, tells.verb, here);
      if (!folder) return [unreadAt(call, place)];
      const { names, verb: _, ...kind } = tells;
      const all = isWithinFolder(root, folder) ? root : folder;
      const { isMeant } = reachOf(folder, names.length ? names : [all]);
      return [{ callId, seq, place, at, folder, isMeant, ...kind }];
    });
  });
  return steps.sort(inOrder);
}

/** What a call did to a file. */
export interface Change extends Spot {
  /** Only its words name the file, so it may have left it as it was. */
  isGuess: boolean;
  /** It removed the file. */
  takes: boolean;
}

/** What the words of the commands say of a file: which commits have it, and what none of them has. */
export interface Way<One extends Change> {
  /** The commits that took it, by their number. */
  taken: number[];
  /** The changes that no commit took, each with the number of the first one that could. */
  open: Array<One & { next: number }>;
  /** A step after the first of them can have staged or committed it, and nobody can tell. */
  isUnsure: boolean;
  /** A commit had one of them, and a later step went back behind it. */
  isReopened: boolean;
  /** Git knows the file after the last commit. */
  isTracked: boolean;
  /** It changed for sure after the last commit. */
  isLater: boolean;
}

/**
 * Follows a file from step to step. `isNew`: Git does not know it before them. The steps come in their
 * order. A long session has thousands of files and as many steps, so a step that can say nothing of
 * the file is only passed.
 */
export function followed<One extends Change>(
  path: string,
  isNew: boolean,
  changes: readonly One[],
  steps: readonly Staging[],
): Way<One> {
  let [isTracked, isLater, n] = [!isNew, false, 0];
  let [isUnsure, isReopened] = [false, false];
  type Changes = Way<One>['open'];
  let [held, staged, unstaged]: [Changes, Changes, Changes] = [[], [], []];
  const taken: number[] = [];
  const coming = changes.toSorted(inOrder);
  let passed = 0;
  const changeUntil = (step?: Staging) => {
    for (let one = coming[passed]; one && !(step && isBefore(step, one)); one = coming[passed]) {
      unstaged.push({ ...one, next: n });
      isLater ||= !one.isGuess;
      passed += 1;
    }
  };
  for (const step of steps) {
    changeUntil(step);
    if (!staged.length && !unstaged.length && !held.length) {
      // Nothing of the file is there yet, or any more.
      if (passed === coming.length) break;
      if (step.takes) n += 1;
      continue;
    }
    if (!step.takes && !step.isUnread && !step.isMeant(path)) continue;
    const { takes, isKnown, isUpdate, isUnread, goesBack, folder = '' } = step;
    const isApart = takes !== undefined && takes !== 'named' && !isWithinFolder(folder, path);
    if (goesBack && held.length) {
      [held, staged, isTracked, isReopened] = [[], [...held, ...staged], !isNew, true];
    }
    if (staged.length + unstaged.length > 0) isUnsure ||= isUnread === true || isApart;
    if (isKnown !== undefined && !isUnread && !(isUpdate && !isTracked && !staged.length)) {
      const all = [...staged, ...unstaged];
      [staged, unstaged] = isKnown ? [all, []] : [[], all];
    }
    if (!takes) continue;
    // One that names files takes those as they are, and leaves what else is staged.
    const isWhole = takes === 'named' ? step.isMeant(path) : takes === 'all';
    const its = takes === 'named' && !isWhole ? [] : staged;
    const more = isWhole && (isTracked || its.length > 0) ? unstaged : [];
    const last = isApart || isUnread ? undefined : [...its, ...more].at(-1);
    if (last) {
      taken.push(n);
      held.push(...its, ...more);
      isTracked = !last.takes;
      if (its.length) staged = [];
      if (more.length) unstaged = [];
      if (!staged.length && !unstaged.length) {
        [isUnsure, isReopened] = [false, false];
      }
    }
    isLater = false;
    n += 1;
  }
  changeUntil();
  const open = [...staged, ...unstaged];
  return { taken, open, isUnsure, isReopened, isTracked, isLater };
}
