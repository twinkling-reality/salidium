import { commandWrites } from '../shell/commandWrites.ts';
import type { RunState } from '../state/runState.ts';
import { isWithinFolder } from '../verification/folders.ts';
import { folderOf, has, isPath, LONGEST, namesIn, reachOf, STAGED } from './gitWords.ts';

// Which new files Git knows. A step like `git stash` takes a new file away once it was staged, and
// leaves it where it is before.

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
  isKnown: boolean;
  names: readonly string[];
  /** It is a commit, of what is staged, or also of all changes to files that Git knows, or of these. */
  takes?: 'staged' | 'all' | 'named';
}

const add = (words: readonly string[]): Tells | undefined =>
  has(words, /^(?:-u|--update|-N|--intent-to-add|-n|--dry-run)$/)
    ? undefined
    : { isKnown: true, names: namesIn(words) };

/** Behind these stands a message, a file with one, a person or a date. */
const VALUED =
  /^(?:-[a-zA-Z]*[mFCct]|--(?:message|file|author|date|template|reuse-message|fixup))$/;

function commit(words: readonly string[]): Tells | undefined {
  if (has(words, /^--dry-run$/)) return undefined;
  const own = words.filter((_, n) => !VALUED.test(words[n - 1] ?? ''));
  const names = namesIn(own);
  const isAll = has(own, /^(?:-[b-ln-zA-Z]*a[a-zA-Z]*|--all)$/);
  const takes = names.length ? 'named' : isAll ? 'all' : 'staged';
  return { isKnown: true, names, takes };
}

/** By the words behind the name of the command. */
const TELLS: Record<string, (words: readonly string[]) => Tells | undefined> = {
  add,
  stage: add,
  commit,
  // The first name can be a commit.
  reset: (words) =>
    has(words, /^--(?:hard|soft|keep|merge)$/)
      ? undefined
      : { isKnown: false, names: namesIn(words).filter(isPath) },
  restore: (words) =>
    has(words, STAGED) ? { isKnown: false, names: namesIn(words, '-s', '--source') } : undefined,
  rm: (words) => (has(words, /^--cached$/) ? { isKnown: false, names: namesIn(words) } : undefined),
};

export interface Staging extends Spot, Pick<Tells, 'takes'> {
  at: string;
  isKnown: boolean;
  isMeant: (path: string) => boolean;
}

/** So many commands with Git are read for this, the newest. */
const COMMANDS = 200;
/** With a step that changes the folder the reader hands out the words of all steps. */
const FIRST = 'cd .; ';
/** The path of a file that is written behind a command says in which folder the command ended. */
const LAST = '/.at';

/**
 * The steps with which Git got to know files, those that took them out again, and its commits, in
 * their order.
 */
export function stagingIn(state: RunState, told: TellsOf, root: string): Staging[] {
  const calls = Object.values(state.activities).flatMap((call) => {
    const { command } = (call.input.kind === 'command' && told(call.callId)) || {};
    return command?.includes('git') && command.length <= LONGEST ? [{ call, command }] : [];
  });
  const steps = calls.slice(-COMMANDS).flatMap(({ call, command }) => {
    const from = (call.input.kind === 'command' ? call.input.cwd : undefined) ?? state.cwd;
    const read = commandWrites(`${FIRST}${command}\n\ntouch .${LAST}`, from);
    const end = read.files.at(-1)?.path;
    const here = end?.endsWith(LAST) ? end.slice(0, -LAST.length) : from;
    const { callId, seqCalled, seqCompleted: seq = seqCalled, endedAt: at = '', status } = call;
    // Of a command that failed the last step did, and then nothing was staged. Behind it is LAST.
    const last = status === 'failed' && read.steps?.filter(({ program }) => program).at(-2);
    return (read.steps ?? []).flatMap((step) => {
      const { program, words, place } = step;
      if (step === last) return [];
      const verb = words.indexOf(program.slice('git '.length), 1);
      const tells = program.startsWith('git ') && TELLS[words[verb] ?? '']?.(words.slice(verb + 1));
      const folder = tells && folderOf(words, verb, here);
      if (!folder) return [];
      const { isKnown, names, takes } = tells;
      const all = isWithinFolder(root, folder) ? root : folder;
      const { isMeant } = reachOf(folder, names.length ? names : [all]);
      const kind = takes ? { takes } : {};
      return [{ callId, seq, place: place - FIRST.length, at, isKnown, isMeant, ...kind }];
    });
  });
  return steps.sort(inOrder);
}
