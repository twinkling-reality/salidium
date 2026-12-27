import type { StoredEvent } from '@salidium/protocol';
import { type GitMove, KEPT_BY_GIT } from '../shell/changes.ts';
import { type CommandStep, stepsOf } from '../shell/commandWrites.ts';
import { lostText } from '../verification/deriveVerification.ts';
import { isWithinFolder, resolveFolder } from '../verification/folders.ts';
import { isFailure } from '../verification/judgeRuns.ts';
import { judgeIssuesAgain } from '../verification/judgeSession.ts';
import { planCommand } from '../verification/planCommand.ts';
import type { ChangeLog } from './changeLog.ts';
import { judgeCommand } from './didWrite.ts';
import { ownEntry } from './keyedRecord.ts';
import type { Activity, GitStepSeen, RunState, Verification } from './runState.ts';
import { judgeTurnsAgain } from './settledTurns.ts';
import { passedBefore } from './unsureTrials.ts';

/*
 * `git stash; npm test; git stash pop`: these tests looked at the files without the changes of the
 * session. `git switch old; npm test; git switch main`: and these at those of another commit. So
 * their pass answers no failure, and their failure is none of the files as they are.
 *
 * A mark that is wrong hides a failure. So a run that did not pass gets one only where the record
 * proves that it saw other files: that Git took them away, that it brought them back, and that
 * nothing took them away once more. As long as they are away the files are what the run saw, so it
 * is one like any other. A pass hides nothing, and gets its mark where that can have been so.
 */

/** The time between two steps of Git in which a working tree had other files. */
interface Span {
  kind: 'stash' | 'other';
  tree: string;
  from: GitStepSeen;
  to: GitStepSeen;
  /** The step that made it known, in whose order they stand. It can be behind `to`. */
  by: GitStepSeen;
  /** Both steps are proven, and of a stash that it held changes. */
  isSure: boolean;
  /**
   * Of another commit: its name as it was said, and in its `Stop`. Then the call that left the files
   * as they are, and those that did nothing but go there and further.
   */
  on?: string | undefined;
  left?: { at: string | undefined; first: string; goes: ReadonlySet<string> };
  /** A later step can have made the files again what they were in it. */
  isUndone?: true;
  /** So many ended before it. */
  before: number;
  /** A run that did not pass is in it. */
  hasFailed?: true;
  /** Whether its files were there again when it was looked at last. */
  seen?: string;
}

/** What `git stash` keeps. */
interface Entry {
  by: GitStepSeen;
  /** Absent: only a part of the changes, or they came back already. */
  tree?: string;
  /** So many spans had ended when it was made. */
  after: number;
}

/** A branch or a commit on which a working tree was, one after the other. */
interface Stop {
  name: string | undefined;
  /** The step that went there. The first one was there before. */
  by?: GitStepSeen;
  /** So many spans had ended when it went. */
  after?: number;
}

const HAS_GIT = /\bgit\b/;
const MOVES =
  /\b(?:stash|checkout|switch|restore|reset|clean|apply|pull|merge|rebase|cherry-pick|revert|am|bisect|read-tree|checkout-index|update-ref|filter-branch)\b/;
/** Without one of these nothing went away that could come back. */
const BEGINS = /\b(?:stash|checkout|switch)\b/;

/** What Git prints of `git stash`, in the order of the steps. */
const PUT_ASIDE = /^(?:Saved working directory and index state |(No local changes to save))/gm;
const DROPPED = /^Dropped (?:refs\/)?stash@\{\d+\} \([0-9a-f]{7,64}\)/gm;
const NOT_BACK =
  /^(?:The stash entry is kept in case you need it again|CONFLICT |No stash entries found)/m;
/** The files that a status names, as Git prints it behind what came back. */
const NAMED = /^\t(?:modified|deleted|new file|renamed|typechange): +(.+)$/gm;
/** What Git prints for each branch/commit switch or stay, in order (excluding Note: which precedes HEAD is now at). */
const GO_RESULT =
  /^(?:Switched to (?:a new )?branch '([^']+)'|HEAD is now at |Already on '([^']+)')/gm;
const ALREADY_ON = /^Already on '/m;
const STAYED = /^(?:Already on '|Updated \d+ paths? from )/m;
const REFUSED = /^(?:error|fatal): /m;
const IS_RELATIVE = /[~^@]|^HEAD\b/;
/** So many files are kept of one step. */
const NAMES = 50;
/** So many of the last spans are looked at again when files went away or came back. */
const ASKED = 20;

/** Follows the steps of Git in a command that came to its end, or whose better record came. */
export function followGit(
  state: RunState,
  a: Activity,
  e: StoredEvent,
  output: string,
  log: ChangeLog,
  hasRun?: boolean,
  recheck = false,
): void {
  if (a.input.kind !== 'command') return;
  const known = state.gitSteps ?? [];
  const prevLen = known.length;
  const command = a.whole ?? a.input.command;
  // Of a long command only its first record holds all the words.
  const isRead =
    !lostText(a) &&
    HAS_GIT.test(command) &&
    MOVES.test(command) &&
    (known.length > 0 || BEGINS.test(command));
  let steps = known;
  if (isRead) {
    let calls = seenCalls.get(state);
    if (!calls) {
      calls = new Set(known.map(({ callId }) => callId));
      seenCalls.set(state, calls);
    }
    const told = calls.has(a.callId) ? known.filter(({ callId }) => callId === a.callId) : [];
    const own = stepsIn(state, a, e, output).map((step) => {
      // The state can know only the new branch when the better record comes.
      const was = told.find(({ place }) => place === step.place)?.was;
      return was ? { ...step, was } : step;
    });
    if (own.length > 0) calls.add(a.callId);
    if (told.length === 0) steps = inOrder(state, known, own);
    else if (JSON.stringify(told) !== JSON.stringify(own))
      steps = inOrder(
        state,
        known.filter((step) => !told.includes(step)),
        own,
      );
  }
  if (steps.length === 0) return;
  const isSame = steps === known && steps.length === prevLen;
  if (
    !recheck &&
    isSame &&
    !(hasRun ?? state.verifications.some(({ callId }) => callId === a.callId))
  )
    return;
  state.gitSteps = steps;
  if (markRuns(state, a, e.seq, recheck)) log.hasNewMarks = true;
}

/** Re-evaluates `other` failure spans whose proof depends on `passedBefore`. */
export function recheckOtherSpans(state: RunState, seq: number, log: ChangeLog, at?: string): void {
  if (!state.gitSteps?.length) return;
  let hasOther = false;
  for (const run of state.verifications) {
    if (run.aside?.kind === 'other' && isFailure(run) && (at === undefined || at <= run.at)) {
      hasOther = true;
      break;
    }
  }
  if (!hasOther) return;
  if (markRuns(state, undefined, seq, true)) log.hasNewMarks = true;
}

/** Two records of the call say different things, so nobody knows any more what its steps did. */
export function doubtGit(state: RunState, a: Activity, seq: number, log: ChangeLog): void {
  if (!state.gitSteps?.some(({ callId }) => callId === a.callId)) return;
  state.gitSteps = state.gitSteps.map((step) =>
    step.callId === a.callId ? { ...step, isSure: false } : step,
  );
  if (markRuns(state, a, seq)) log.hasNewMarks = true;
}

/** The steps of a command that did something, or may have. */
function stepsIn(state: RunState, a: Activity, e: StoredEvent, output: string): GitStepSeen[] {
  if (a.input.kind !== 'command') return [];
  if (e.kind === 'tool.failed' && (e.cause === 'rejected' || e.cause === 'denied')) return [];
  const { callId } = a;
  const { cwd = state.cwd || undefined, command: kept, background } = a.input;
  const command = a.whole ?? kept;
  const { works, moments, damaged, lost } = planCommand(command, cwd);
  const all = moments.flatMap(({ work = -1, beside }) =>
    (works[work]?.touches ?? []).flatMap(({ move }) => (move ? [{ move, beside }] : [])),
  );
  const is = (does: GitMove['does']) => all.filter(({ move }) => move.does === does);
  const [puts, brings, drops, goes] = [is('puts'), is('brings'), is('drops'), is('goes')];
  const parts = stepsOf(command, cwd)?.steps ?? [];
  // Count only parsed `git stash` commands so quoted text in echo/grep/commit -m does not clear tracking.
  const stashSteps = parts.filter(({ program, words }) => {
    if (program !== 'git stash') return false;
    const rest = words.slice(words.indexOf('stash') + 1);
    const verb = rest.find(
      (w, n) => !w.startsWith('-') && !/^(?:-[a-z]*m|--message)$/.test(rest[n - 1] ?? ''),
    );
    return !/^(?:list|show|create)$/.test(verb ?? '');
  }).length;
  // Where not each of them was found, nobody knows what lies there any more.
  const found = puts.length + brings.length + drops.length;
  if (damaged || lost || found < stashSteps)
    return [{ callId, does: 'drops', place: 0, folder: null, isSure: false }];
  const judged = judgeCommand(parts, e);
  const failed = state.verifications.filter(
    (run) => run.callId === callId && run.outcome === 'fail' && !run.others,
  );
  /** Whether it waits with `&&` for a check that failed. */
  const isKeptOut = (move: GitMove) =>
    failed.some((run) => {
      const [from, to] = [run.place, move.place].map((at) =>
        parts.findIndex(({ place }) => place === at),
      ) as [number, number];
      return from >= 0 && from < to && parts.slice(from + 1, to + 1).every(isNextOnly);
    });
  const put = [...output.matchAll(PUT_ASIDE)].map(([, none]) => none === undefined);
  const goLines = [...output.matchAll(GO_RESULT)].map(([, branch, stayed]) => ({
    branch,
    stayed,
  }));
  const isError = e.kind === 'tool.failed' || (e.kind === 'tool.completed' && e.isError);
  const taken = [...brings, ...drops].filter(({ move }) => !move.keeps && !move.all);
  const areDropped = taken.length === (output.match(DROPPED) ?? []).length;
  const isAlone = all.length === 1;
  /** Undefined: nobody knows. */
  const wentWell = (move: GitMove, at: number): boolean | undefined => {
    if (background) return undefined;
    if (!judged.mayWrite(move.place) || isKeptOut(move)) return false;
    // That it passed does not say that there was something to put aside.
    if (move.does === 'puts') return put.length === puts.length ? put[at] : undefined;
    if (move.does === 'brings' && NOT_BACK.test(output)) return false;
    if (move.does === 'goes') {
      if (goLines.length === goes.length) {
        const line = goLines[at];
        if (line?.stayed !== undefined) return false;
        // A standalone failing switch may have hit a hook; a later step proves HEAD moved.
        const hasLaterStep = parts.some((p) => p.place > move.place);
        return isError && !hasLaterStep ? undefined : true;
      }
      if (ALREADY_ON.test(output)) return undefined;
      if (isAlone && STAYED.test(output)) return false;
      // `git stash branch <name>` proves its branch switch only from Git's output.
      if (brings.some((one) => one.move.place === move.place)) return undefined;
    }
    if (areDropped && taken.some((one) => one.move === move))
      return !(parts.length === 1 && isError);
    const isRefused = move.does === 'brings' ? NOT_BACK.test(output) : STAYED.test(output);
    const samePlace = all.every((one) => one.move.place === move.place);
    if ((isAlone || samePlace) && (isRefused || (e.kind === 'tool.failed' && REFUSED.test(output))))
      return false;
    return judged.hasPassed(move.place) || undefined;
  };
  const changed =
    e.kind === 'tool.completed' && e.result.kind === 'command' ? e.result.changed : undefined;
  const isElse = works.some(({ touches = [] }) =>
    touches.some(({ move, aside, compared, path }) =>
      Boolean(!move && !aside && !compared && !path?.startsWith(KEPT_BY_GIT)),
    ),
  );
  return all.flatMap(({ move, beside }): GitStepSeen[] => {
    const { does, files, detached, ...rest } = move;
    const list = does === 'puts' ? puts : goes;
    const at = list.findIndex((one) => one.move === move);
    const isDone = beside ? undefined : wentWell(move, at);
    if (isDone === false) return [];
    const folder = move.folder === undefined ? cwd : move.folder;
    // Files that the session did not change before are the same in both.
    const isOwn = (path: string) => (state.files[path]?.firstChangedAt ?? '~') < beganAt(a);
    if (files && !ownOf(state, files).some(isOwn)) return [];
    const names =
      does === 'brings'
        ? [...output.matchAll(NAMED)].flatMap(([, name = '']) => resolveFolder(folder, name) ?? [])
        : // Where nothing else did, what the command changed is what went.
          does === 'puts' && works.length === 1
          ? (changed?.files ?? []).map(({ path }) => path)
          : [];
    const own = names.length > 0 ? ownOf(state, names) : [];
    const branch = state.worktree?.branch ?? state.gitBranch;
    const line =
      isDone && does === 'goes' && goLines.length === goes.length ? goLines[at] : undefined;
    const isHead = line !== undefined && line.branch === undefined && line.stayed === undefined;
    const to = line?.branch ?? rest.to;
    const isDetached = detached || isHead;
    return [
      {
        ...rest,
        ...{ callId, does, folder: folder ?? null, isSure: isDone === true },
        ...(own.length > 0 ? { names: own.slice(0, NAMES) } : {}),
        ...(to ? { to } : {}),
        ...(isDetached ? { detached: true as const } : {}),
        // The record can name the new one already.
        ...(does === 'goes' && branch && branch !== to && at === 0 ? { was: branch } : {}),
        ...(isElse ? { isElse } : {}),
      },
    ];
  });
}

const isNextOnly = ({ joint, groups, not }: CommandStep) => joint === '&&' && !groups && !not;

/** Those of the files and folders in which a file of this session lies, by the names of the state. */
function ownOf(state: RunState, names: readonly string[]): string[] {
  return Object.values(state.files).flatMap(({ path }) => {
    const own = resolveFolder(state.cwd, path) ?? path;
    return names.some((name) => isWithinFolder(name, own)) ? [path] : [];
  });
}

const beganAt = (call: Activity) => call.beganAt ?? call.startedAt;

/** A list of its own each time that a step from before the last one comes or goes. */
function inOrder(state: RunState, known: GitStepSeen[], own: GitStepSeen[]): GitStepSeen[] {
  if (own.length === 0) return known;
  const callOf = ({ callId }: GitStepSeen) => ownEntry(state.activities, callId);
  const isLater = (one: GitStepSeen, other: GitStepSeen) => {
    const [a, b] = [callOf(one), callOf(other)];
    if (!a || !b || a === b) return one.place - other.place;
    const [from, to] = [beganAt(a), beganAt(b)];
    return from === to ? a.seqCalled - b.seqCalled : from < to ? -1 : 1;
  };
  const [last, first] = [known.at(-1), own[0]];
  if (state.gitSteps === known && last && first && isLater(last, first) < 0) {
    known.push(...own);
    return known;
  }
  return [...known, ...own].sort(isLater);
}

// ---- The times in which files were away

/** What is known of the steps up to one of them, so that a new one is only added to it. */
interface Followed {
  steps: readonly GitStepSeen[];
  read: number;
  /** In the order in which they ended. */
  spans: Span[];
  /** By the first working tree of a project, because all of them have one list. */
  entries: Map<string, Entry[]>;
  stops: Map<string, Stop[]>;
  /** So many of the first spans of a tree were asked whether they are undone. */
  undone: Map<string, number>;
  /** Of a tree whose files are away now: so many spans had ended when they went. */
  away: ReadonlyMap<string, number>;
  /** Those whose runs are looked at again when files went away or came back. */
  watched: Span[];
}
const followed = new WeakMap<RunState, Followed>();
const seenCalls = new WeakMap<RunState, Set<string>>();

/** The working tree in which a folder lies, and the first one of its project. */
export function treeOf(state: RunState, folder: string | null | undefined) {
  const at = folder === null ? null : resolveFolder(state.cwd, folder ?? '.');
  if (at === null) return undefined;
  const own = state.worktree?.root ?? state.repoRoot ?? state.cwd;
  if (isWithinFolder(own, at) || isWithinFolder(at, own))
    return { root: own, main: state.worktree?.mainRoot ?? own };
  const [root = at, main = at] = MADE.exec(at) ?? [];
  return { root, main };
}
/** Where the programs of agents make them. */
const MADE = /^(.*)\/(?:\.claude\/worktrees|\.worktrees)\/[^/]+(?=\/|$)/;

/** Follows the steps that are new, and gives the spans that are new or not what they were. */
function follow(state: RunState): {
  now: Followed;
  changed: Span[];
  stashFlips: Set<Span>;
  isRecheck: boolean;
} {
  const { gitSteps: steps = [] } = state;
  const before = followed.get(state);
  const isOn = before?.steps === steps;
  const now: Followed = isOn
    ? before
    : {
        ...{ steps, read: 0, spans: [], watched: [], away: new Map() },
        ...{ entries: new Map(), stops: new Map(), undone: new Map() },
      };
  followed.set(state, now);
  const changed: Span[] = [];
  const stashFlips = new Set<Span>();
  const undo = (tree?: string) => {
    for (let at = now.undone.get(tree ?? '') ?? 0; at < now.spans.length; at += 1) {
      const span = now.spans[at] as Span;
      if (span.isUndone || (tree && span.tree !== tree)) continue;
      span.isUndone = true;
      changed.push(span);
    }
    now.undone.set(tree ?? '', now.spans.length);
  };
  for (; now.read < steps.length; now.read += 1) {
    const { length } = now.spans;
    take(state, now, steps[now.read] as GitStepSeen, undo);
    changed.push(...now.spans.slice(length));
  }
  now.away = awayIn(now);
  const old = now.watched.length - ASKED;
  now.watched = now.watched.filter((span, at) => {
    // Many of them would be looked at each time. So the failures of the old ones just stay open.
    if (at < old && isAway(span, now)) span.isUndone = true;
    const seen = `${isAway(span, now)} ${isThere(span, now)}`;
    if (seen !== span.seen) {
      changed.push(span);
      // Only a failing run depends on whether a stash span is away right now.
      if (isOn && span.kind === 'stash' && !span.isUndone && span.seen !== undefined)
        stashFlips.add(span);
    }
    span.seen = seen;
    return !span.isUndone || (at >= old && span.kind === 'other');
  });
  if (isOn || !before) return { now, changed, stashFlips, isRecheck: false };
  // Most of them are what they were before a late record came.
  const names = (one: Followed) => new Map(one.spans.map((span) => [nameOf(span, one), span]));
  const [then, there] = [names(before), names(now)];
  for (const [name, span] of there) if (then.get(name)?.hasFailed) watch(now, span);
  const only = (some: Map<string, Span>, others: Map<string, Span>) =>
    [...some].flatMap(([name, span]) => (others.has(name) ? [] : [span]));
  return {
    now,
    changed: [...only(then, there), ...only(there, then)],
    stashFlips,
    isRecheck: true,
  };
}

/** Whether files of its tree are away now that were not when it ended. */
const isAway = ({ tree, before }: Span, { away }: Followed) => before < (away.get(tree) ?? 0);
/** Whether the commit that was checked out in it is so now. */
const isThere = ({ tree, left }: Span, { stops }: Followed) =>
  left !== undefined && stops.get(tree)?.at(-1)?.name === left.at;

const nameOf = (span: Span, now: Followed) => {
  const { from, to, isSure, isUndone, on } = span;
  const ends = [from.callId, from.place, to.callId, to.place, on];
  return [...ends, isSure, isUndone || isAway(span, now), isThere(span, now)].join(' ');
};

function watch(now: Followed, span: Span): void {
  if (span.hasFailed) return;
  span.hasFailed = true;
  span.seen = `${isAway(span, now)} ${isThere(span, now)}`;
  if (span.kind === 'stash') now.watched.push(span);
}

/** The trees whose files are away now: in a stash that did not come back, or on another branch. */
function awayIn({ entries, stops, spans }: Followed): Map<string, number> {
  const away = new Map<string, number>();
  // Any unpopped stash entry on a tree keeps every span on that tree away, including nested pops.
  for (const all of entries.values())
    for (const { tree } of all) if (tree) away.set(tree, spans.length);
  for (const [tree, way] of stops) {
    const { after } = way.findLast(({ by }) => by && !by.begins) ?? {};
    if (after !== undefined) away.set(tree, Math.max(after, away.get(tree) ?? 0));
  }
  return away;
}

function take(state: RunState, now: Followed, step: GitStepSeen, undo: (tree?: string) => void) {
  const { spans, entries: all, stops } = now;
  const { does, entry: at, isSure } = step;
  const tree = treeOf(state, step.folder);
  if (does === 'takes') return undo(tree?.root);
  if (!tree) {
    if (does === 'goes') stops.clear();
    else all.clear();
    return undo();
  }
  const { root, main } = tree;
  if (does === 'goes') {
    const way: Stop[] = stops.get(root) ?? [{ name: step.was }];
    stops.set(root, way);
    const { to } = step;
    // `HEAD~1` is another commit wherever it is said.
    const name = to && IS_RELATIVE.test(to) ? `${to} of ${way.at(-1)?.name}` : to;
    let back = to === '-' ? way.length - 2 : way.findLastIndex((one) => one.name === name);
    if (!isSure || name === undefined || (to === '-' && back < 0) || back === way.length - 1) {
      stops.delete(root);
      return undo(root);
    }
    // Where no record names the first branch, this can be it.
    const isGuess = back < 0 && way.length > 1 && !way[0]?.name && !step.begins;
    if (isGuess) {
      way[0] = { name };
      back = 0;
    }
    if (back < 0) {
      way.push({ name, by: step, after: spans.length });
      return undefined;
    }
    const left = way.splice(back + 1).flatMap(({ name, by }) => (by ? [{ name, by }] : []));
    const goes = new Set(left.flatMap(({ by }) => (by.isElse ? [] : by.callId)));
    const first = (left[0]?.by ?? step).callId;
    const { length: before } = spans;
    let isOther = false;
    for (const [n, { name: at, by: from }] of left.entries()) {
      const to = left[n + 1]?.by ?? step;
      // On a new branch the files are what they were, until there is a commit on it.
      isOther ||= !from.begins || hasCommitted(state, root, from, to);
      if (!isOther) continue;
      const span: Span = {
        ...{ kind: 'other', tree: root, from, to, by: step, before, isSure: !isGuess },
        ...{ on: from.to, left: { at, first, goes } },
      };
      spans.push(span);
      now.watched.push(span);
    }
    return undefined;
  }
  const entries = all.get(main) ?? [];
  all.set(main, entries);
  if (does === 'puts') {
    entries.push({ by: step, after: spans.length, ...(step.part ? {} : { tree: root }) });
    return undefined;
  }
  // One that may not be there makes the numbers of the others unsure.
  const isCounted = at === 0 || entries.every(({ by }) => by.isSure);
  const entry = at === undefined ? undefined : entries.at(-1 - at);
  if (does === 'brings' && isCounted && entry?.tree === root) {
    const isProven = entry.by.isSure;
    const span = { kind: 'stash' as const, tree: root, from: entry.by, to: step, by: step };
    spans.push({ ...span, before: spans.length, isSure: isSure && isProven });
    delete entry.tree;
  }
  if (step.keeps) return undefined;
  if (step.all && isSure) entries.length = 0;
  else if (isSure && isCounted && at !== undefined && entry?.by.isSure !== false) {
    if (entry) entries.splice(entries.indexOf(entry), 1);
  } else {
    // Of what is left nobody knows whether it is still away.
    if (entries.some((one) => one !== entry && one.tree)) undo(root);
    entries.length = 0;
  }
  return undefined;
}

/** Whether a commit was made there between two steps, so that the branch that began has other files. */
function hasCommitted(state: RunState, root: string, from: GitStepSeen, to: GitStepSeen): boolean {
  const { made, commits } = state.git;
  const [a, b] = [from, to].map(({ callId }) => ownEntry(state.activities, callId));
  if (!a || !b) return false;
  return (made ?? commits).some(
    ({ at, folder }) =>
      at >= beganAt(a) && at <= (b.endedAt ?? at) && treeOf(state, folder)?.root === root,
  );
}

// ---- The runs

type Point = Pick<Verification, 'callId' | 'place'>;

/** Whether the second one began when the first one had ended. */
function isBehind(state: RunState, first: Point, then: Point): boolean {
  if (first.callId === then.callId) return (first.place ?? 0) < (then.place ?? 0);
  const a = ownEntry(state.activities, first.callId);
  const b = ownEntry(state.activities, then.callId);
  if (!a?.endedAt || !b) return false;
  return a.endedAt === beganAt(b) ? a.seqCalled < b.seqCalled : a.endedAt < beganAt(b);
}

function isIn(state: RunState, run: Verification, { tree, from, to }: Span): boolean {
  if (run.folder === null || !isBehind(state, from, run) || !isBehind(state, run, to)) return false;
  const root = treeOf(state, run.folder)?.root;
  return root !== undefined && (root === tree || isWithinFolder(tree, root));
}

/** Whether the record proves of a run that did not pass that it saw other files than there are now. */
function isProven(state: RunState, run: Verification, span: Span, now: Followed): boolean {
  if (!span.isSure || span.isUndone || isAway(span, now)) return false;
  if (span.kind === 'stash') return true;
  // Two names can stand for the same files. That the same check passed before shows that they do not.
  return span.left !== undefined && passedBefore(state, run, span.left.first, span.left.goes);
}

/**
 * Marks the runs in such a time, and takes the mark from those that turn out to be in none. Gives
 * whether there was one.
 */
function markRuns(state: RunState, a: Activity | undefined, seq: number, recheck = false): boolean {
  const { now, changed, stashFlips, isRecheck } = follow(state);
  const fullRecheck = recheck || isRecheck;
  const { spans } = now;
  const marks = new Map<Verification, Verification>();
  const spanBounds = (list: Span[]) =>
    list.map((span) => ({
      span,
      from: ownEntry(state.activities, span.from.callId),
      to: ownEntry(state.activities, span.to.callId),
    }));
  const bounds = spanBounds(changed);
  const passBounds =
    stashFlips.size > 0 ? bounds.filter(({ span }) => !stashFlips.has(span)) : bounds;
  const rangeOf = (list: typeof bounds) => {
    let since = '~';
    let until = '';
    for (const { from, to } of list) {
      const fromAt = from?.endedAt ?? '';
      if (fromAt < since) since = fromAt;
      if (to && beganAt(to) > until) until = beganAt(to);
    }
    return { since, until };
  };
  const failRange = rangeOf(bounds);
  const passRange = stashFlips.size > 0 ? rangeOf(passBounds) : failRange;
  const after = (first: Activity | undefined, firstPlace: number, b: Activity, bPlace: number) => {
    if (!first) return false;
    if (first === b) return firstPlace < bPlace;
    if (!first.endedAt) return false;
    const at = beganAt(b);
    return first.endedAt === at ? first.seqCalled < b.seqCalled : first.endedAt < at;
  };
  for (const run of state.verifications) {
    const isPass = run.outcome === 'pass';
    // One without a result says nothing about any files.
    if (!isPass && !isFailure(run)) continue;
    if (!fullRecheck && run.callId !== a?.callId) {
      const list = isPass ? passBounds : bounds;
      const { since, until } = isPass ? passRange : failRange;
      // Most runs are far from what is new.
      if (list.length === 0 || run.at < since || (run.startedAt ?? run.at) > until) continue;
      const runCall = ownEntry(state.activities, run.callId);
      const runRoot = run.folder === null ? undefined : treeOf(state, run.folder)?.root;
      if (!runCall || !runRoot) continue;
      const runPlace = run.place ?? 0;
      const isHit = list.some(
        ({ span, from, to }) =>
          (runRoot === span.tree || isWithinFolder(span.tree, runRoot)) &&
          after(from, span.from.place ?? 0, runCall, runPlace) &&
          to !== undefined &&
          after(runCall, runPlace, to, span.to.place ?? 0),
      );
      if (!isHit) continue;
    }
    // Behind its last span a run is behind all of them.
    let at = spans.length - 1;
    while (at >= 0 && isBehind(state, run, (spans[at] as Span).by)) at -= 1;
    const around = spans.slice(at + 1).filter((one) => isIn(state, run, one));
    if (!isPass) for (const one of around) watch(now, one);
    const span = around.find((one) =>
      isPass ? !isThere(one, now) : isProven(state, run, one, now),
    );
    const { aside, ...rest } = run;
    if (span?.kind === aside?.kind && span?.on === aside?.on) continue;
    const { kind, on } = span ?? {};
    marks.set(run, kind ? { ...rest, aside: { kind, ...(on ? { on } : {}) } } : rest);
  }
  if (marks.size === 0) return false;
  judgeTurnsAgain(state);
  state.verifications = state.verifications.map((run) => marks.get(run) ?? run);
  judgeIssuesAgain(state, seq);
  return true;
}

/** Stashes recorded in this session that have not been popped or dropped. */
export function openStashesOf(
  state: RunState,
): Array<{ at: string; callId: string; folder?: string }> {
  if (!state.gitSteps?.length) return [];
  const { now } = follow(state);
  const out: Array<{ at: string; callId: string; folder?: string }> = [];
  for (const entries of now.entries.values()) {
    for (const { by, tree } of entries) {
      if (!tree) continue;
      const call = ownEntry(state.activities, by.callId);
      const at = call?.endedAt ?? call?.startedAt;
      if (!at) continue;
      out.push({ at, callId: by.callId, ...(by.folder ? { folder: by.folder } : {}) });
    }
  }
  return out.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
}
