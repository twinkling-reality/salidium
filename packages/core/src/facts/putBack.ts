import { commandWrites } from '../shell/commandWrites.ts';
import type { FileState, RunState, UnreadChange } from '../state/runState.ts';
import { isWithinFolder, resolveFolder } from '../verification/folders.ts';
import { folderOf, has, isPath, LAST, LONGEST, namesIn, reachOf, STAGED } from './gitWords.ts';
import { followed, isBefore, type Staging, stagingIn, type TellsOf } from './staged.ts';
import { isApart, treesOf } from './trees.ts';

// Which files a later command of Git may have put back as they were. Its words say which files it is
// about, and no record says what became of them.

/** What a step of Git does with the files that were changed before it. */
interface Does {
  /** 'aside': until a later step brings them back. 'patches': each file can be in that patch. */
  does: 'back' | 'aside' | 'brings' | 'patches';
  /** The files and folders that it names. Absent: all of the repository. */
  names?: readonly string[];
  /** The commit that it takes them from. Absent: the last one. */
  from?: string | undefined;
  /** The new files that it takes too: those that were staged, or all. 'only': it takes no others. */
  fresh?: 'staged' | 'too' | 'only';
  /** What Git has staged stays as it is, so a later step can take the files from there. */
  keepsStaged?: true;
}

interface GitStep extends Does {
  place: number;
  folder: string;
  isLast: boolean;
}

/** From a stash comes what was put aside, and from a commit what it holds. */
const taken = (from: string | undefined, names: readonly string[]): Does | undefined =>
  names.length ? { does: from?.startsWith('stash') ? 'brings' : 'back', names, from } : undefined;

const ALL: Does = { does: 'back', fresh: 'staged' };

/** By the words behind the name of the command. */
const DOES: Record<string, (words: readonly string[]) => Does | undefined> = {
  checkout(words) {
    const end = words.indexOf('--');
    const names = namesIn(end < 0 ? words : words.slice(0, end));
    // Without the two dashes the first name can be a commit, and alone it is a branch.
    const from = end < 0 && isPath(names[0]) ? undefined : names.shift();
    const found = taken(from, end < 0 ? names : words.slice(end + 1));
    return found ?? (has(words, /^(?:-f|--force)$/) ? ALL : undefined);
  },
  switch: (words) => (has(words, /^(?:-f|--force|--discard-changes)$/) ? ALL : undefined),
  restore(words) {
    const at = words.findIndex((word) => /^(?:-s|--source)(?:=|$)/.test(word));
    const isStaged = has(words, STAGED);
    const last = isStaged ? 'HEAD' : undefined;
    const from = at < 0 ? last : (words[at]?.split('=')[1] ?? words[at + 1]);
    const found = taken(from, namesIn(words, '-s', '--source'));
    return (
      found && {
        ...found,
        ...(isStaged ? {} : { keepsStaged: true }),
        ...(from ? { fresh: 'staged' } : {}),
      }
    );
  },
  // With "--keep" it stops where a change would be lost.
  reset: (words) => (has(words, /^--keep$/) ? undefined : { ...ALL, from: namesIn(words)[0] }),
  clean(words) {
    const names = namesIn(words, '-e', '--exclude');
    return { does: 'back', names: names.length ? names : ['.'], fresh: 'only' };
  },
  stash(words) {
    const [first = ''] = words;
    const verb = /^\w/.test(first) ? first : 'push';
    if (/^(?:pop|apply|branch)$/.test(verb)) return { does: 'brings' };
    if (verb !== 'push' && verb !== 'save') return undefined;
    // The words behind "save" are a message.
    const names = verb === 'save' ? [] : namesIn(words, '-m', '--message');
    if (names[0] === 'push') names.shift();
    return {
      does: 'aside',
      ...(names.length ? { names } : {}),
      ...(has(words, /^(?:-\w*k\w*|--keep-index)$/) ? {} : { fresh: 'staged' }),
      ...(has(words, /^(?:-\w*[ua]\w*|--include-untracked|--all)$/) ? { fresh: 'too' } : {}),
    };
  },
  apply: (words) =>
    has(words, /^(?:-R|--(?:reverse|check|stat|numstat|summary|cached))$/)
      ? undefined
      : { does: 'patches' },
  am: (words) =>
    has(words, /^--(?:abort|quit|skip|show-current-patch\b.*)$/) ? undefined : { does: 'patches' },
};

/** Whether the words of a step say which files here it puts back, if any. A patch can hold all. */
export const isReadHere = (what: string): boolean =>
  /^git (?:checkout|clean|reset|restore|stash|switch|worktree)$/.test(what);

/** Of one command so many steps are read. */
const STEPS = 20;

/**
 * The steps of Git at these places of a command that put files back, each with the folder in which it
 * runs. One more step that writes a file is put before each of them. So the reader hands out the words
 * of all steps, and says where that file is. The state has only the last step for a file. So one
 * between these places counts too when it takes files from another commit.
 */
function stepsAt(command: string, all: readonly number[], from: string): GitStep[] {
  if (!command.includes('git') || command.length > LONGEST) return [];
  const places = all.filter((place) => place < command.length).slice(-STEPS);
  const marked = places.map((at, n) => `touch .at${n}; ${command.slice(at, places[n + 1])}`);
  const { files, steps = [] } = commandWrites(
    `cd .; ${command.slice(0, places[0])}${marked.join('')}`,
    from,
  );
  const folders = new Map(files.map(({ path }) => [path.replace(/^.*\//, ''), path] as const));
  const last = steps.findLastIndex(({ program }) => program);
  let next: { place: number; here: string } | undefined;
  const found = steps.toReversed().flatMap(({ program, words }, back) => {
    const n = steps.length - 1 - back;
    const mark = steps[n - 1]?.words[1] ?? '';
    const [at, file] = [places[Number(mark.slice(3))], folders.get(mark)];
    const isMarked = at !== undefined && file !== undefined;
    if (isMarked) next = { place: at, here: file.slice(0, -mark.length - 1) };
    const name = program.slice('git '.length);
    const verb = words.indexOf(name, 1);
    const does = program.startsWith('git ') && DOES[name]?.(words.slice(verb + 1));
    if (!does || !next || !(isMarked || (does.names && does.from))) return [];
    const { place, here } = next;
    const folder = folderOf(words, verb, here);
    return folder
      ? [{ ...does, place: isMarked ? place : place - 1, folder, isLast: n === last }]
      : [];
  });
  return found.reverse();
}

/** The steps of Git at these places of a call that is recorded with its command. */
function stepsOf(
  state: RunState,
  callId: string,
  places: Iterable<number>,
  told: TellsOf,
): GitStep[] {
  const [call, text] = [state.activities[callId], told(callId)];
  if (call?.input.kind !== 'command' || !text) return [];
  const inOrder = [...places].sort((a, b) => a - b);
  return stepsAt(text.command, inOrder, call.input.cwd ?? state.cwd);
}

/** Whether this step only drops what the last commit does not have, so that it writes nothing new. */
export const onlyDrops = (
  state: RunState,
  { callId, place }: Pick<UnreadChange, 'callId' | 'place'>,
  told: TellsOf,
): boolean =>
  stepsOf(state, callId, [place], told).some(
    (step) => step.place === place && step.does === 'back' && (!step.from || LAST.test(step.from)),
  );

/** What Git prints when it left all files as they were. */
const NOTHING = /^(?:No local changes to save|Updated 0 paths |error: pathspec )/m;

/** These take over what is committed already. */
const TAKES_OVER = /^(?:revert|cherry-pick|merge)/;

interface Commit {
  callId: string;
  seq: number;
  at: string;
}

/**
 * The commits that can hold a change of the files, also those that were amended since. One of which
 * nobody knows counts too, unless its command failed.
 */
function commitsOf(state: RunState, other: string | undefined): Commit[] {
  const { made, commits, unsure = [] } = state.git;
  const all = [
    ...(made ?? commits).filter(({ kind = '' }) => !TAKES_OVER.test(kind)),
    ...unsure.filter(({ what, callId }) => what === 'commit' && !state.activities[callId]?.isError),
  ];
  return all.flatMap(({ callId = '', folder }) => {
    const call = isApart(state, other, folder) ? undefined : state.activities[callId];
    return call ? [{ callId, seq: call.seqCompleted ?? 0, at: call.endedAt ?? '' }] : [];
  });
}

/** Whether a step takes a file from the last commit, after the step `by` took it from another. */
const isFromLast = ({ does, names, from, fresh }: Does, by: Does): boolean =>
  fresh !== 'only' &&
  (does === 'aside' || (from ? LAST.test(from) : !names || by.keepsStaged === true));

/**
 * The step of a command that may have put a file back. `lost`: the file was new, so when it was put
 * back as it was before, it is gone. `gone`: a command removed it before that step. `mayGo`: it is
 * `lost` though it was there before, because the step may have moved or removed it. `older`: it came
 * from another commit than the last.
 */
export interface PutBack {
  step: string;
  lost?: true;
  gone?: true;
  mayGo?: true;
  older?: true;
}

/**
 * By the path of a file: the call of the command after its last change that may have put it back.
 * `unread`: the steps that may have changed files and may have run.
 */
export function putBack(
  state: RunState,
  files: readonly FileState[],
  unread: ReadonlyArray<Pick<UnreadChange, 'callId' | 'place' | 'goes'>>,
  told: TellsOf,
): Map<string, PutBack> {
  // One whose changes are listed is the last of its files.
  const places = new Map<string, Set<number>>();
  const add = (callId: string, place: number) =>
    places.set(callId, (places.get(callId) ?? new Set()).add(place));
  for (const { callId, place, goes } of unread) if (!goes) add(callId, place);
  for (const { changeCount, lastCallId, lastChangePlace } of files)
    if (changeCount > 1 && lastChangePlace !== undefined) add(lastCallId, lastChangePlace);
  const { root, isOther } = treesOf(state);
  const steps = [...places].flatMap(([callId, at]) => {
    const all = stepsOf(state, callId, at, told);
    const call = state.activities[callId];
    if (!call || (all.length === 1 && NOTHING.test(told(callId)?.output ?? ''))) return [];
    const seq = call.seqCompleted ?? call.seqCalled;
    return all
      .filter(({ does, isLast }) => does === 'brings' || !isLast || call.status !== 'failed')
      .map((step) => {
        const { names, folder } = step;
        const all = isWithinFolder(root, folder) ? root : folder;
        return { ...step, callId, seq, ...reachOf(folder, names ?? [all]) };
      });
  });
  steps.sort((a, b) => a.seq - b.seq || a.place - b.place);

  const commits = steps.length ? commitsOf(state, isOther ? root : undefined) : [];
  const inCommits = new Set((state.git.made ?? state.git.commits).map(({ callId }) => callId));
  const back = new Map<string, PutBack>();
  let known: Staging[] | undefined;
  const staging = () => {
    known ??= stagingIn(state, told, root).filter(
      ({ takes, callId }) => !takes || inCommits.has(callId),
    );
    return known;
  };
  let read: Set<string> | undefined;
  /** Whether the words of all these commits say which files they take. */
  const areRead = (all: readonly Commit[]) => {
    read ??= new Set(staging().flatMap(({ takes, callId }) => (takes ? [callId] : [])));
    return all.every(({ callId }) => read?.has(callId));
  };
  for (const file of files) {
    const { path, made, lastCallId, lastChangeSeq, lastChangePlace = -1, changeCount } = file;
    // As the names in commands are read: /private/tmp is /tmp.
    const where = resolveFolder(null, path) ?? path;
    const last = { callId: lastCallId, seq: lastChangeSeq, place: lastChangePlace };
    let its: Staging[] | undefined;
    let passed = 0;
    /** Whether Git knew this new file. What only drops later changes leaves it as it was staged. */
    const isKnown = (step: (typeof steps)[number]) => {
      its ??= staging().filter(
        (one) =>
          one.isKnown !== undefined &&
          !one.isUpdate &&
          one.at >= file.firstChangedAt &&
          (changeCount > 1 || isBefore(last, one)) &&
          one.isMeant(where),
      );
      // The steps come in their order.
      while (its[passed] && isBefore(its[passed] as Staging, step)) passed += 1;
      const newest = its[passed - 1];
      return newest?.isKnown === true && (step.fresh === 'staged' || isBefore(newest, last));
    };
    /** What the words of the commands until this step say of its last change, or of all since a time. */
    const wayTo = (step: (typeof steps)[number], since?: string) => {
      const before = staging().filter((one) => isBefore(one, step) && (!since || one.at >= since));
      const change = { ...last, isGuess: false, takes: file.gone === true };
      const first = { ...change, callId: '', seq: -1 };
      return followed(where, made === true, since ? [first, change] : [change], before);
    };
    /** Whether a commit has its last change, and still is behind the last one, before this step. */
    const isHeld = (step: (typeof steps)[number]) => {
      const all = commits.filter(({ seq }) => seq >= lastChangeSeq && seq <= step.seq);
      if (!all.length) return false;
      const { open, isUnsure } = wayTo(step);
      if (!open.length) return true;
      return isUnsure || !areRead(all) ? undefined : false;
    };
    let by: (typeof steps)[number] | undefined;
    for (const step of steps) {
      const { does, callId, place, seq, names, from, fresh } = step;
      const isLater =
        callId !== lastCallId
          ? seq > lastChangeSeq
          : place > lastChangePlace || (place === lastChangePlace && changeCount > 1);
      if (!isLater || !step.isMeant(where)) continue;
      const isCommitted = isHeld(by ?? step);
      if (does === 'brings' || does === 'patches') {
        // From a stash comes only what was put aside.
        if (does === 'patches' || by?.does === 'aside') by = undefined;
      } else if (by) {
        // The last commit is still the one that holds the change.
        const { seq: before } = by;
        const isSame = by.names && !commits.some((one) => one.seq > before && one.seq <= seq);
        if (isCommitted !== false && isSame && isFromLast(step, by)) by = undefined;
      } else {
        // What is committed goes only with that commit, and what Git does not know stays.
        const takesNew = fresh === 'too' || fresh === 'only';
        const isNamed = names !== undefined && step.isNamed(where);
        const isSafe =
          isCommitted !== false
            ? !from || LAST.test(from)
            : made && !takesNew && !isNamed && !isKnown(step);
        // Where nobody knows whether a commit has it, only what the step names is told.
        const isLeft = isNamed && !(isSafe && isCommitted);
        if (!(fresh === 'only' && !made) && (isLeft || !isSafe)) by = step;
      }
    }
    if (!by) continue;
    const { seq, fresh, from } = by;
    const isOlder = from !== undefined && !LAST.test(from);
    const since = made
      ? commits.filter((one) => one.at >= file.firstChangedAt && one.seq <= seq)
      : [];
    const held = since.length && areRead(since) ? wayTo(by, file.firstChangedAt).taken : since;
    // Another commit than the last has the file only when more than one was made since it is there.
    const isLost =
      made && (fresh === 'only' || (fresh && !held.length) || (isOlder && held.length === 1));
    back.set(path, {
      step: by.callId,
      ...(isLost ? { lost: true } : {}),
      ...(isOlder ? { older: true } : {}),
    });
  }
  return back;
}
