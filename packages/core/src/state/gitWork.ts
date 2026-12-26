import type { GitOperation, StoredEventOf } from '@salidium/protocol';
import { detectGitWork, type GitStep } from '../verification/classifyCommand.ts';
import { isElsewhere, resolveFolder } from '../verification/folders.ts';
import { type ChangeLog, shortSha } from './changeLog.ts';
import type { TerminalVerdict } from './fidelity.ts';
import { branchNamed, commitsIn, type GitLine, pushesIn } from './gitLines.ts';
import type { Activity, RunState } from './runState.ts';

/** Of a commit that was not made. Any other error can be that of another step. */
const NOT_COMMITTED =
  /^(?:fatal: (?:not a git repository|failed to write commit object)|error: Committing is not possible|Aborting commit)/im;
const NOT_PUSHED =
  /^(?:error: failed to push|hint: (?:Updates were rejected|See the 'Note about fast-forwards')|fatal: (?:not a git repository|The current branch|No configured push|unable to access|Could not read from remote))/m;

type Commit = RunState['git']['commits'][number];

/** Puts one at its time. The record of a helper is read after the whole record of the session. */
function putAtItsTime<T extends { at: string }>(list: T[], one: T): void {
  list.splice(list.findLastIndex(({ at }) => at <= one.at) + 1, 0, one);
}

/** What the end of a command says: of all its steps, or with `isAnswer` perhaps only of the last. */
type End = { verdict: TerminalVerdict; isAnswer: boolean };

/**
 * Whether each step was made, with the lines that Git printed of it, null for one that it refused.
 * `isDenied`: it said of one of them in other words that it was not made.
 */
function judge(
  steps: readonly GitStep[],
  told: ReadonlyArray<GitLine | null>,
  { verdict, isAnswer }: End,
  isDenied: boolean,
): Array<{ step: GitStep; made: boolean | undefined; lines: GitLine[] }> {
  const loud = steps.filter(({ quiet }) => !quiet);
  const from = loud.length ? loud : steps;
  const isWhole = told.length === from.length;
  const lines = isWhole ? told : told.filter((one) => one !== null);
  let denials = told.length - lines.length + (isDenied ? 1 : 0);
  // Where some are missing, a command that failed did not come to its last steps, and of one that
  // went well `tail` cut off what the first ones told.
  const missing = verdict === 'pass' ? Math.max(0, from.length - lines.length) : 0;
  const of = new Map(steps.map((step): [GitStep, Array<GitLine | null>] => [step, []]));
  for (const [n, line] of lines.entries())
    of.get(from[Math.min(missing + n, from.length - 1)] ?? {})?.push(line);
  return steps.map((step) => {
    // Its own good end tells more than words, which can be those of another step.
    const isGood = verdict === 'pass' && step.end !== 'hidden' && !isAnswer;
    const all = of.get(step) ?? [];
    const own = all.filter((line) => line !== null).filter(({ isGuess }) => isGood || !isGuess);
    if (isGood || own.length) return { step, made: true, lines: own };
    const isNone =
      all.includes(null) ||
      denials-- > 0 ||
      (verdict === 'fail' && !step.end) ||
      // Git told of another one, and so it would have told of this one.
      (!step.quiet && lines.some((line) => line && !line.isGuess));
    return { step, made: isNone ? false : undefined, lines: [] };
  });
}

/**
 * The commits and the pushes in a command. Git's own lines tell of them, else the end of the whole
 * command. What neither tells is kept as not known. A better record of the same call can tell it
 * later, and tells what is known once more.
 */
export function recordGitWork(
  state: RunState,
  a: Activity,
  e: StoredEventOf<'tool.completed'> | StoredEventOf<'tool.failed'>,
  log: ChangeLog,
  output: string,
  verdict: TerminalVerdict | 'refused',
  op?: GitOperation,
): void {
  if (a.input.kind !== 'command') return;
  const { git } = state;
  const { callId } = a;
  const isNew = (known: Array<{ callId?: string }> = []) =>
    !known.some((one) => one.callId === callId);
  if (op && isNew(git.operations)) git.operations.push({ op, at: e.ts, callId });
  // The folder of a call is whole here, but the shell of Git for Windows writes the drive C as `/c`.
  const from = a.input.cwd ? resolveFolder(state.cwd, a.input.cwd) : state.cwd;
  const work = a.reading?.git ?? detectGitWork(a.input.command, from || undefined);
  const { commit: commits = op?.commit && [{}], push: pushes = op?.push && [{}] } = work;

  /** Keeps those of which nobody knows whether they were made, in the place of what stood there. */
  const keepUnsure = (what: 'commit' | 'push', all: ReturnType<typeof judge>) => {
    const unsure = (git.unsure ?? []).filter((one) => one.callId !== callId || one.what !== what);
    for (const { made } of all)
      if (made === undefined) putAtItsTime(unsure, { what, at: e.ts, callId });
    if (git.unsure || unsure.length) git.unsure = unsure;
  };
  if (verdict === 'refused') {
    keepUnsure('commit', []);
    keepUnsure('push', []);
    return;
  }
  // An end with 1 that only means "no" can also be that of a step before the one that was asked.
  const isAnswer =
    e.kind === 'tool.completed' && e.result.kind === 'command' && e.result.exit.answer === 1;
  const end = { verdict, isAnswer };
  // Where the shell could not go, the steps behind took place where it was.
  const [, nowhere = ''] = /^.*\bcd: (.+)$/m.exec(output) ?? [];
  const placeOf = ({ folder }: GitStep) => {
    const name = folder?.split('/').at(-1);
    return name && nowhere.includes(name) ? undefined : folder;
  };

  if (commits && isNew(git.made)) {
    const own = op?.commit;
    const read = commitsIn(output, work.status);
    // What the program of the agent says of a commit is right, but it says it of one alone.
    const isRead = read.some((line) => line && !line.isGuess && line.sha === own?.sha);
    const told = own && !isRead ? [{ sha: own.sha, branch: branchNamed(own.branch) }] : read;
    const all = judge(commits, told, end, NOT_COMMITTED.test(output));
    for (const { step, made, lines } of all) {
      if (!made) continue;
      const kind = (commits.length === 1 && own?.kind) || (step.amend && 'amend');
      for (const [n, { sha = '', branch }] of (lines.length ? lines : [{}]).entries())
        recordCommit(state, log, {
          ...{ sha, at: e.ts, callId, folder: placeOf(step) },
          ...(kind && n === 0 ? { kind } : {}),
          ...(branch ? { branch } : {}),
        });
    }
    keepUnsure('commit', all);
  }
  if (pushes && isNew(git.pushes)) {
    const read = pushesIn(output);
    const told = op?.push && !read.some((line) => line) ? [op.push] : read;
    const all = judge(pushes, told, end, !read.includes(null) && NOT_PUSHED.test(output));
    for (const { step, made, lines } of all) {
      const { branch } = lines.find((line) => line.branch) ?? {};
      if (made) putAtItsTime(git.pushes, { branch, at: e.ts, callId, folder: placeOf(step) });
    }
    keepUnsure('push', all);
  }
}

function recordCommit(state: RunState, log: ChangeLog, commit: Commit): void {
  const { git } = state;
  const { sha } = commit;
  const isOther = ({ folder }: Commit) => isElsewhere(state, folder);
  const add = (list: Commit[], one: Commit) => {
    // An amended commit takes the place of the one before it in the same project.
    if (/^amend/.test(one.kind ?? '')) {
      const before = isOther(one)
        ? list.findLastIndex(({ folder }) => folder === one.folder)
        : list.findLastIndex((other) => !isOther(other));
      if (before >= 0) list.splice(before, 1);
    }
    list.push(one);
    return list;
  };
  git.made ??= [...git.commits];
  putAtItsTime(git.made, commit);
  // One that came late can be the one that another amended since.
  if (git.made.at(-1) === commit) add(git.commits, commit);
  else git.commits = git.made.reduce(add, []);
  if (sha && git.commits.findLast((one) => !isOther(one)) === commit) git.head = sha;
  log.add('what', sha ? `Committed ${shortSha(sha)}` : 'Committed', sha ? 'observed' : 'inferred', {
    sha: sha || undefined,
  });
}
