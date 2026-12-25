import { commandWrites } from '../shell/commandWrites.ts';
import { looksLikeFile } from '../shell/scriptWrites.ts';
import type { Activity, FileState, RunState, UnreadChange } from '../state/runState.ts';
import { detectGitWork } from '../verification/classifyCommand.ts';
import { isWithinFolder, resolveFolder } from '../verification/folders.ts';
import { treesOf } from './trees.ts';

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
  /** It takes files that Git does not know yet: those too, or no others. */
  fresh?: 'too' | 'only';
  /** What Git has staged stays as it is, so a later step can take the files from there. */
  keepsStaged?: true;
}

interface GitStep extends Does {
  place: number;
  folder: string;
  isLast: boolean;
}

/** The words that are neither options nor the values of these options. */
const namesIn = (words: readonly string[], ...valued: string[]) =>
  words.filter((word, n) => !/^-./.test(word) && !valued.includes(words[n - 1] ?? ''));
const has = (words: readonly string[], option: RegExp) => words.some((word) => option.test(word));
const isPath = (word = '') => looksLikeFile(word) || /^\.{1,2}(?:\/|$)|\/$/.test(word);

/** From a stash comes what was put aside, and from a commit what it holds. */
const taken = (from: string | undefined, names: readonly string[]): Does | undefined =>
  names.length ? { does: from?.startsWith('stash') ? 'brings' : 'back', names, from } : undefined;

/** By the words behind the name of the command. */
const DOES: Record<string, (words: readonly string[]) => Does | undefined> = {
  checkout(words) {
    const end = words.indexOf('--');
    const names = namesIn(end < 0 ? words : words.slice(0, end));
    // Without the two dashes the first name can be a commit, and alone it is a branch.
    const from = end < 0 && isPath(names[0]) ? undefined : names.shift();
    const found = taken(from, end < 0 ? names : words.slice(end + 1));
    return found ?? (has(words, /^(?:-f|--force)$/) ? { does: 'back' } : undefined);
  },
  switch: (words) =>
    has(words, /^(?:-f|--force|--discard-changes)$/) ? { does: 'back' } : undefined,
  restore(words) {
    const at = words.findIndex((word) => /^(?:-s|--source)(?:=|$)/.test(word));
    const isStaged = has(words, /^(?:-\w*S\w*|--staged)$/);
    const last = isStaged ? 'HEAD' : undefined;
    const from = at < 0 ? last : (words[at]?.split('=')[1] ?? words[at + 1]);
    const found = taken(from, namesIn(words, '-s', '--source'));
    return found && !isStaged ? { ...found, keepsStaged: true } : found;
  },
  // With "--keep" it stops where a change would be lost.
  reset: (words) =>
    has(words, /^--keep$/) ? undefined : { does: 'back', from: namesIn(words)[0] },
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

/** A longer command is not read again, and of others so many steps and names. */
const LONGEST = 20_000;
const STEPS = 20;
const NAMES = 200;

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
    const other = words.indexOf('-C') + 1;
    const folder = other && other < verb ? resolveFolder(here, words[other] ?? '') : here;
    return folder
      ? [{ ...does, place: isMarked ? place : place - 1, folder, isLast: n === last }]
      : [];
  });
  return found.reverse();
}

/** Whether names in a command are a file or a folder over it. Of a pattern both ends count. */
function reachOf(folder: string, names: readonly string[]) {
  const whole = new Set<string | null>();
  const patterns: Array<[start: string, end: string]> = [];
  for (const name of names.slice(0, NAMES)) {
    const pieces = name.split(/[*?[\]]/);
    const [start = '', end] = [pieces[0], pieces.at(-1)];
    const path = resolveFolder(folder, start || '.');
    if (pieces.length === 1) whole.add(path);
    else patterns.push([`${path}${!start || start.endsWith('/') ? '/' : ''}`, end ?? '']);
  }
  return {
    isNamed: (path: string) => whole.has(path),
    isMeant(path: string) {
      for (let at = path.length; at > 0; at = path.lastIndexOf('/', at - 1)) {
        const over = path.slice(0, at);
        if (whole.has(over)) return isWithinFolder(over, path);
      }
      return patterns.some(([start, end]) => path.startsWith(start) && path.endsWith(end));
    },
  };
}

/** What Git prints when it left all files as they were. */
const NOTHING = /^(?:No local changes to save|Updated 0 paths |error: pathspec )/m;

/** The line in which Git names the commit that it made. A later step can fail behind it. */
const COMMITTED = /\[[^\]]*\s[0-9a-f]{7,40}\]/;
const NOTHING_COMMITTED = /nothing (?:added )?to commit|no changes added to commit/i;

/**
 * Whether a command committed something. The state has only the commits that stand at the end: there
 * one that was amended has the place of the later command.
 */
function hasCommitted({ input, result, reading, isError }: Activity): boolean {
  if (input.kind !== 'command' || result?.kind !== 'command') return false;
  if (result.gitOperation) return result.gitOperation.commit !== undefined;
  if (!(reading?.git ?? detectGitWork(input.command)).commit) return false;
  const { outputExcerpt } = result;
  return COMMITTED.test(outputExcerpt) || !(isError || NOTHING_COMMITTED.test(outputExcerpt));
}

const LAST = /^(?:HEAD|@)$/;

/** Whether a step takes a file from the last commit, after the step `by` took it from another. */
const isFromLast = ({ does, names, from, fresh }: Does, by: Does): boolean =>
  fresh !== 'only' &&
  (does === 'aside' || (from ? LAST.test(from) : !names || by.keepsStaged === true));

/** `lost`: the file was new, so when it was put back as it was before, it is gone. */
export interface PutBack {
  step: string;
  lost?: true;
}

/**
 * By the path of a file: the call of the command after its last change that may have put it back.
 * `unread`: the steps that may have changed files and may have run. `told`: a command as far as it is
 * recorded, and what it printed.
 */
export function putBack(
  state: RunState,
  files: readonly FileState[],
  unread: ReadonlyArray<Pick<UnreadChange, 'callId' | 'place' | 'goes'>>,
  told: (callId: string) => { command: string; output: string } | undefined,
): Map<string, PutBack> {
  // One whose changes are listed is the last of its files.
  const places = new Map<string, Set<number>>();
  const add = (callId: string, place: number) =>
    places.set(callId, (places.get(callId) ?? new Set()).add(place));
  for (const { callId, place, goes } of unread) if (!goes) add(callId, place);
  for (const { changeCount, lastCallId, lastChangePlace } of files)
    if (changeCount > 1 && lastChangePlace !== undefined) add(lastCallId, lastChangePlace);
  const { root } = treesOf(state);
  const steps = [...places].flatMap(([callId, at]) => {
    const [call, text] = [state.activities[callId], told(callId)];
    if (call?.input.kind !== 'command' || !text) return [];
    const { command, output } = text;
    const from = call.input.cwd ?? state.cwd;
    const all = stepsAt(
      command,
      [...at].sort((a, b) => a - b),
      from,
    );
    if (all.length === 1 && NOTHING.test(output)) return [];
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

  const commits = steps.length
    ? Object.values(state.activities)
        .filter(hasCommitted)
        .map(({ seqCompleted = 0, endedAt = '' }) => ({ seq: seqCompleted, at: endedAt }))
    : [];
  const back = new Map<string, PutBack>();
  for (const file of files) {
    const { path, made, lastCallId, lastChangeSeq, lastChangePlace = -1, changeCount } = file;
    // As the names in commands are read: /private/tmp is /tmp.
    const where = resolveFolder(null, path) ?? path;
    let by: (typeof steps)[number] | undefined;
    for (const step of steps) {
      const { does, callId, place, seq, names, from, fresh } = step;
      const isLater =
        callId !== lastCallId
          ? seq > lastChangeSeq
          : place > lastChangePlace || (place === lastChangePlace && changeCount > 1);
      if (!isLater || !step.isMeant(where)) continue;
      const isCommitted = commits.some(
        (one) => one.seq >= lastChangeSeq && one.seq <= (by ?? step).seq,
      );
      if (does === 'brings' || does === 'patches') {
        // From a stash comes only what was put aside.
        if (does === 'patches' || by?.does === 'aside') by = undefined;
      } else if (by) {
        // The last commit is still the one that holds the change.
        const { seq: before } = by;
        const isSame = by.names && !commits.some((one) => one.seq > before && one.seq <= seq);
        if (isCommitted && isSame && isFromLast(step, by)) by = undefined;
      } else {
        // What is committed goes only with that commit, and what Git does not know stays.
        const isSafe = isCommitted ? !from || LAST.test(from) : made && !fresh;
        const isNamed = names !== undefined && step.isNamed(where);
        if (!(fresh === 'only' && !made) && (isNamed || !isSafe)) by = step;
      }
    }
    if (!by) continue;
    const { seq, fresh, from } = by;
    const held = commits.filter((one) => one.at >= file.firstChangedAt && one.seq <= seq).length;
    // Another commit than the last has the file only when more than one was made since it is there.
    const isElsewhere = from !== undefined && !LAST.test(from) && held === 1;
    const isLost = made && (fresh === 'only' || (fresh ? !held : isElsewhere));
    back.set(path, { step: by.callId, ...(isLost ? { lost: true } : {}) });
  }
  return back;
}
