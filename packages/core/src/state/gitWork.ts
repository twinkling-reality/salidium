import type { GitOperation, StoredEventOf } from '@salidium/protocol';
import { detectGitWork, type GitStep } from '../verification/classifyCommand.ts';
import { isElsewhere, resolveFolder } from '../verification/folders.ts';
import { type ChangeLog, shortSha } from './changeLog.ts';
import type { TerminalVerdict } from './fidelity.ts';
import { branchNamed, commitsIn, type GitLine, pushesIn } from './gitLines.ts';
import { ownEntry } from './keyedRecord.ts';
import { headBefore } from './quietCommits.ts';
import type { Activity, RunState } from './runState.ts';

/** Of a commit that was not made. Any other error can be that of another step. */
const NOT_COMMITTED =
  /^(?:fatal: (?:not a git repository|failed to write commit object)|error: Committing is not possible|Aborting commit)/im;
const NOT_PUSHED =
  /^(?:error: failed to push|hint: (?:Updates were rejected|See the 'Note about fast-forwards')|fatal: (?:not a git repository|The current branch|No configured push|unable to access|Could not read from remote))/m;

/** What only a push prints that sent nothing. */
const PUSH_RAN =
  /^(?:error: failed to push|hint: (?:Updates were rejected|See the 'Note about fast-forwards' in 'git push)|Everything up-to-date)/m;

type Commit = RunState['git']['commits'][number];

type ByTime = ReadonlyArray<{ at: string }>;

/** The place in a list by time behind all of which this is true. */
function placeAfter(list: ByTime, isEarly: (at: string) => boolean): number {
  let [place, end] = [0, list.length];
  while (place < end) {
    const middle = (place + end) >> 1;
    if (isEarly((list[middle] as { at: string }).at)) place = middle + 1;
    else end = middle;
  }
  return place;
}
/** Behind all that are not later. */
const placeBehind = (list: ByTime, time: string) => placeAfter(list, (at) => at <= time);
/** Behind all that are earlier. */
const placeBefore = (list: ByTime, time: string) => placeAfter(list, (at) => at < time);

/** Puts one at its time, and says where. The record of a helper is read after that of the session. */
function putAtItsTime<T extends { at: string }>(list: T[], one: T): number {
  const place = placeBehind(list, one.at);
  list.splice(place, 0, one);
  return place;
}

/** Whether a commit of this call is known, also one that was amended since. */
export function madeCommit(state: RunState, call: Activity): boolean {
  const { made, commits } = state.git;
  const all = made ?? commits;
  const { callId, startedAt, endedAt = startedAt } = call;
  // It stands behind what was made before the call began, and before what later calls made.
  for (let n = placeBefore(all, startedAt); all[n]; n += 1) {
    const one = all[n] as Commit;
    if (one.callId === callId) return true;
    const by = one.callId ? ownEntry(state.activities, one.callId) : undefined;
    if ((by?.startedAt ?? one.at) > endedAt) return false;
  }
  return false;
}

/**
 * What the end of a command says: of all its steps, or with `isAnswer` perhaps only of the last.
 * `isCut`: not all that it printed is there.
 */
type End = { verdict: TerminalVerdict; isAnswer: boolean; isCut: boolean };
type Judged = { step: GitStep; made: boolean | undefined; lines: GitLine[] };

/** Whether Git printed this line of that commit. A hook can put the mark of a task beside its words. */
function isOf(line: GitLine, { subject, begin, takes }: GitStep): boolean {
  const { sha, subject: said } = line;
  if (takes === 'merge') return line.isMerge === true;
  if (takes === 'patch') return line.isPatch === true;
  if (takes === 'cherry-pick') return line.isTaken === true;
  if (!sha || !said) return false;
  if (takes === 'revert') return /^(?:Revert|Reapply) "/.test(said);
  if (begin) return said.startsWith(begin);
  if (!subject) return false;
  return said === subject || said.endsWith(` ${subject}`) || said.startsWith(`${subject} `);
}

/**
 * The lines of Git by the steps that made them, null where it refused one. A commit is known by its
 * message (`isNamed`). The others get the lines that are left in the order in which they stand.
 */
function share(
  steps: readonly GitStep[],
  told: ReadonlyArray<GitLine | null>,
  verdict: TerminalVerdict,
) {
  let rest = [...told];
  const of = new Map<GitStep, { lines: Array<GitLine | null>; isNamed: boolean }>();
  for (const step of steps) {
    const own = rest.filter((line) => line && isOf(line, step)).slice(0, step.many ? undefined : 1);
    rest = rest.filter((line) => !line || !own.includes(line));
    of.set(step, { lines: own, isNamed: own.length > 0 });
  }
  const isSure = rest.some((line) => line && !line.isGuess);
  rest = rest.filter((line) => !(line?.isMerge || line?.isPatch || (isSure && line?.isGuess)));
  const open = steps.filter((step) => step.takes !== 'merge' && !of.get(step)?.isNamed);
  const loud = open.filter(({ quiet }) => !quiet);
  const from = loud.length ? loud : open;
  // Where some are missing, a command that failed did not come to its last steps, and of one that
  // went well `tail` cut off what the first ones told.
  const missing = verdict === 'pass' ? Math.max(0, from.length - rest.length) : 0;
  for (const [n, line] of rest.entries()) {
    const step = from[Math.min(missing + n, from.length - 1)];
    if (step) of.get(step)?.lines.push(line);
  }
  return of;
}

/**
 * Whether each step was made, with the lines that Git printed of it. The tests of a program that uses
 * Git, or a hook with them, print the same lines, so one that can be theirs shows nothing.
 * `isDenied`: Git said of one step in other words that it was not made.
 */
function judge(
  steps: readonly GitStep[],
  told: ReadonlyArray<GitLine | null>,
  { verdict, isAnswer, isCut }: End,
  isDenied: boolean,
): Judged[] {
  const of = share(steps, told, verdict);
  let denials = isDenied ? 1 : 0;
  return steps.map((step): Judged => {
    const { lines: all = [], isNamed } = of.get(step) ?? {};
    // Its own good end tells more than words, which can be those of another step.
    const isGood =
      verdict === 'pass' && step.end !== 'hidden' && !isAnswer && step.takes !== 'merge';
    const isBad = verdict === 'fail' && !step.end;
    // What the last step prints stands behind all other lines. Of several nobody knows it before that.
    const own = all.length < 2 || step.many ? all : step.end ? [] : all.slice(-1);
    const isPatch = step.takes === 'patch';
    const lines = own.filter((line): line is GitLine => {
      // Git names each patch before it applies it, so only a good end tells that it went in.
      if (!line || line.isIdle || (isPatch && !isGood)) return false;
      if (isNamed || line.isKnown) return true;
      // Nothing but a push goes to another machine.
      const isElse = (step.after || step.before) && !line.isFar;
      // Git prints nothing of a quiet one, and of several nobody knows where its lines end.
      if (step.quiet || (step.many && isElse)) return false;
      if (isGood) return !step.unseen;
      const isOther = step.subject !== undefined && line.subject !== undefined;
      return !line.isGuess && !isOther && !isElse;
    });
    if (own.some((line) => line?.isIdle)) return { step, made: false, lines: [] };
    // A step that ended badly itself made nothing, but for the first ones of several.
    const isMade = isBad && !step.many ? lines.some(({ isPart }) => isPart) : lines.length > 0;
    if (isGood || isMade) return { step, made: true, lines };
    const isNone =
      // It stopped at the last one that it names.
      (isBad && !(isPatch && all.length > 1)) ||
      step.takes === 'merge' ||
      all.includes(null) ||
      denials-- > 0 ||
      // Git told of another one, and so it would have told of this one.
      (!(step.quiet || step.unseen || isCut || all.length) &&
        told.some((line) => line && !line.isGuess));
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
  const before = a.gitWork;
  const isNew = (known: Array<{ callId?: string }> = []) =>
    !before || !known.some((one) => one.callId === callId);
  if (op && isNew(git.operations)) git.operations.push({ op, at: e.ts, callId });
  // The folder of a call is whole here, but the shell of Git for Windows writes the drive C as `/c`.
  const from = a.input.cwd ? resolveFolder(state.cwd, a.input.cwd) : state.cwd;
  const work = a.reading?.git ?? detectGitWork(a.input.command, from || undefined);
  // The program of the agent finds what it says in the output, also behind a step that only tried.
  const said = work.tried ? undefined : op;
  const { commit: commits = said?.commit && [{}], push: pushes = said?.push && [{}] } = work;
  // Where the shell could not go, the steps behind took place where it was.
  const [, nowhere = ''] = /^.*\bcd: (.+)$/m.exec(output) ?? [];
  const placeOf = ({ folder }: GitStep) => {
    const name = folder?.split('/').at(-1);
    return name && nowhere.includes(name) ? undefined : folder;
  };

  /** The branch that a push names in its words, where Git printed none. */
  const branchOf = ({ to = [] }: GitStep) => {
    const own = state.worktree?.branch ?? state.gitBranch;
    if (own && to.some((name) => name === own || name === `refs/heads/${own}`)) return own;
    const head = to.find((name) => name.startsWith('refs/heads/'));
    return head?.slice('refs/heads/'.length);
  };
  /** Keeps those of which nobody knows whether they were made, in the place of what stood there. */
  const keepUnsure = (what: 'commit' | 'push', all: readonly Judged[]) => {
    if (before === 'unsure')
      git.unsure = git.unsure?.filter((one) => one.callId !== callId || one.what !== what);
    for (const { made, step } of all) {
      if (made !== undefined) continue;
      a.gitWork = 'unsure';
      git.unsure ??= [];
      const { subject, amend, takes } = step;
      const was = what === 'commit' ? headBefore(state) : undefined;
      putAtItsTime(git.unsure, {
        ...{ what, at: e.ts, callId, folder: placeOf(step) },
        ...(subject ? { subject } : {}),
        ...(amend || takes ? { kind: takes ?? 'amend' } : {}),
        ...(was ? { was } : {}),
      });
    }
  };
  if (commits || pushes) a.gitWork = 'read';
  if (verdict === 'refused') {
    keepUnsure('commit', []);
    keepUnsure('push', []);
    return;
  }
  // An end with 1 that only means "no" can also be that of a step before the one that was asked.
  const isAnswer =
    e.kind === 'tool.completed' && e.result.kind === 'command' && e.result.exit.answer === 1;
  const isCut = e.kind === 'tool.failed' ? e.truncated === true : isCutOff(e);
  const end = { verdict, isAnswer, isCut };

  /** How many commits each of the steps made. */
  let newOnes: readonly number[] = [];
  if (commits && isNew(git.made)) {
    const own = op?.commit;
    const read = commitsIn(output, work.status);
    // The program of the agent finds one line of Git, or what looks like it. When that line is there,
    // it is judged like the others.
    const isRead = read.some((line) => own && line?.sha && isSameId(line.sha, own.sha));
    const isKnown = own && !isCut && !output.includes(own.sha);
    const told: typeof read =
      own && !isRead
        ? [{ sha: own.sha, branch: branchNamed(own.branch), ...(isKnown ? { isKnown } : {}) }]
        : read;
    const hasPushed =
      pushes !== undefined && (PUSH_RAN.test(output) || pushesIn(output).length > 0);
    const all = judge(commits, told, end, NOT_COMMITTED.test(output)).map((one) =>
      // The push waited for it.
      one.made === undefined && one.step.sends && hasPushed ? { ...one, made: true } : one,
    );
    for (const { step, made, lines } of all) {
      if (!made) continue;
      const kind = step.takes ?? (step.amend ? 'amend' : commits.length === 1 && own?.kind);
      for (const [n, { sha = '', branch }] of (lines.length ? lines : [{}]).entries())
        recordCommit(state, log, {
          ...{ sha, at: e.ts, callId, folder: placeOf(step) },
          ...(kind && (step.takes || n === 0) ? { kind } : {}),
          ...(branch ? { branch } : {}),
        });
    }
    newOnes = all.map(({ made, lines }) => (made ? Math.max(1, lines.length) : 0));
    keepUnsure('commit', all);
  }
  if (pushes && isNew(git.pushes)) {
    const read = pushesIn(output);
    const told = said?.push && !read.some((line) => line) ? [said.push] : read;
    const all = judge(pushes, told, end, !read.includes(null) && NOT_PUSHED.test(output));
    for (const { step, made, lines } of all) {
      const isTagged = lines.length > 0 ? lines.every(({ isTag }) => isTag) : step.to?.every(isTag);
      if (!made || isTagged) continue;
      const { branch = branchOf(step) } = lines.find((line) => line.branch) ?? {};
      const before = step.behind ? sum(newOnes.slice(-step.behind)) : 0;
      putAtItsTime(git.pushes, {
        ...{ branch, at: e.ts, callId, folder: placeOf(step) },
        ...(before ? { before } : {}),
      });
    }
    keepUnsure('push', all);
  }
}

/** Only an explicit `refs/tags/` prefix proves a ref is a tag without push output. */
const isTag = (name: string) => /^refs\/tags\//.test(name);

const sum = (all: readonly number[]) => all.reduce((one, other) => one + other, 0);

const isSameId = (a: string, b: string) => a.startsWith(b) || b.startsWith(a);
/** The same one, also when the two lists were read back from the store. */
const isSame = (a: Commit, b: Commit) =>
  a.callId === b.callId && a.at === b.at && isSameId(a.sha, b.sha);

const isCutOff = ({ result }: StoredEventOf<'tool.completed'>) =>
  result.kind === 'command' && result.truncated;

const isAmended = ({ kind = '' }: Commit) => kind.startsWith('amend');

/**
 * Keeps a commit at its time. An amended one takes the place of the one before it in the same project,
 * so of all that were made those stand on the page behind which no amended one comes.
 */
export function recordCommit(state: RunState, log: ChangeLog, commit: Commit): void {
  const { git } = state;
  const { sha } = commit;
  const isOther = ({ folder }: Commit) => isElsewhere(state, folder);
  const isBeside = (one: Commit) =>
    isOther(commit) ? one.folder === commit.folder : !isOther(one);
  if (!git.made && git.commits.some(isAmended)) git.hasAmended = true;
  git.made ??= [...git.commits];
  if (isAmended(commit)) git.hasAmended = true;
  const { made, commits } = git;
  const at = putAtItsTime(made, commit);
  const next = (way: 1 | -1): Commit | undefined => {
    for (let n = at + way; made[n]; n += way) if (isBeside(made[n] as Commit)) return made[n];
    return undefined;
  };
  const later = git.hasAmended ? next(1) : undefined;
  if (later && isAmended(later)) {
    // One that came late is the one that was amended, and not the one before it.
    const before = isAmended(commit) ? undefined : next(-1);
    if (before) putAtItsTime(commits, before);
  } else {
    const before = isAmended(commit) ? next(-1) : undefined;
    if (before) {
      let gone = placeBehind(commits, before.at) - 1;
      while (gone >= 0 && !isSame(commits[gone] as Commit, before)) gone -= 1;
      if (gone >= 0) commits.splice(gone, 1);
    }
    putAtItsTime(commits, commit);
  }
  if (sha && !isOther(commit) && commits.findLast((one) => !isOther(one)) === commit)
    git.head = sha;
  log.add('what', sha ? `Committed ${shortSha(sha)}` : 'Committed', sha ? 'observed' : 'inferred', {
    sha: sha || undefined,
  });
}
