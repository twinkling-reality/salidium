import type { CommandChanges, FileChange, FileChangeKind, StoredEvent } from '@salidium/protocol';
import {
  type CommandStep,
  type CommandWrite,
  commandWrites,
  type Strayed,
  type UnreadWrite,
} from '../shell/commandWrites.ts';
import { looksLikeFile } from '../shell/scriptWrites.ts';
import {
  checkOutputs,
  lastWorkingStep,
  plannedChecks,
  worksBesideGit,
} from '../verification/classifyCommand.ts';
import { isWithinFolder, pathBelow, resolveFolder } from '../verification/folders.ts';
import { basename, ChangeLog } from './changeLog.ts';
import { type DidWrite, isEarly, judgeCommand, withoutOthersQuestions } from './didWrite.ts';
import {
  forgetEdits,
  hasRecordedFile,
  judgeRunsAgain,
  noteEdit,
  outdateRuns,
} from './editOrder.ts';
import {
  applyFileChange,
  changeVerb,
  goneFiles,
  markRemovedUnknown,
  noteFate,
  noteGone,
  renameFile,
} from './fileChanges.ts';
import { ownEntry, setEntry } from './keyedRecord.ts';
import type { Activity, FileState, RunState, Turn, UnreadChange } from './runState.ts';
import { judgeTurnsAgain } from './settledTurns.ts';

const MAX_UNREAD = 50;
const MAX_GOES = 1000;
/** Up to this many files a command changed are told one by one. */
const TOLD_ALONE = 5;

/** The name the session already has for a path: whole, or seen from the session's folder. */
export function knownName(state: RunState, path: string): string {
  if (ownEntry(state.files, path)) return path;
  const others = [path.startsWith('/private/') ? path.slice('/private'.length) : `/private${path}`];
  if (state.cwd && isWithinFolder(state.cwd, path)) others.push(pathBelow(state.cwd, path));
  return others.find((other) => ownEntry(state.files, other)) ?? path;
}

/**
 * Files that a command is recorded to have changed, and that another session in the same folder may
 * have changed in that time. What the session changed at another time as well is its own.
 */
export function markShared(state: RunState, callId: string, paths: readonly string[]): void {
  let marked = false;
  for (const path of paths) {
    const file = ownEntry(state.files, knownName(state, path));
    if (file?.lastCallId !== callId || file.changeCount !== 1 || file.shared) continue;
    Object.assign(file, { inferred: true, shared: true });
    marked = true;
  }
  if (!marked) return;
  forgetEdits(state);
  judgeTurnsAgain(state);
  judgeRunsAgain(state);
}

/** macOS gives `/tmp` and `/var` a second name below `/private`. */
export const withoutPrivate = (path: string) => path.replace(/^\/private(?=\/)/, '');

/**
 * Takes over the files a finished command changed. What the agent's own tool recorded comes first,
 * then what the words of the command say, which also reach files that Git does not see. A command
 * that failed or was stopped counts too, because it may have written before; one that was refused
 * never comes here. When a better record of the same command comes, its words are not told again,
 * except for the moves and removals that the first record left open.
 */
export function applyCommandWrites(
  state: RunState,
  a: Activity,
  e: StoredEvent,
  log: ChangeLog,
  turn: Turn | undefined,
): void {
  const changed =
    e.kind === 'tool.completed' && e.result.kind === 'command' ? e.result.changed : undefined;
  const { openWrites } = a;
  const runs = state.verifications.filter((run) => run.callId === a.callId);
  const isBehind = a.input.kind === 'command' && a.input.background === true;
  // What a command in the background prints is not in its record.
  const steps = a.writes?.steps?.map((step) =>
    isBehind ? { ...step, mute: true as const } : step,
  );
  const judged = steps && judgeCommand(steps, withoutOthersQuestions(e, steps));
  if (judged && !openWrites) followStrayed(state, a, judged.strayed);
  const writes = openWrites ? { files: openWrites, unread: [] } : a.writes;
  const mayWrite = ({ place }: { place: number }) => judged?.mayWrite(place) !== false;
  if (openWrites) {
    const names = openWrites.flatMap(({ path, movedFrom = path }) => [path, movedFrom]);
    const told = new Set(names.map((name) => knownName(state, name)));
    takeBack(state, a.callId, (one) => (one.path ? told.has(one.path) : !mayWrite(one)));
  }
  const tests = runs.filter((run) => run.method === 'test' && !run.caveats.includes('not-started'));
  const makes = [
    ...(a.writes?.unread ?? []),
    ...tests.map(({ place = 0 }) => ({ what: A_TEST_RUN, place })),
  ].filter(mayWrite);
  // What waits for a check that failed did not run.
  const failed = runs
    .filter((run) => !run.others)
    .filter((run) => run.outcome === 'fail' || run.caveats.includes('not-started'))
    .filter((run) => !run.caveats.includes('exit-masked'))
    .flatMap((run) => (run.place === undefined ? [] : [run.place]));
  const ran = ({ place, needs }: { place: number; needs?: number }) =>
    needs === undefined || !failed.some((at) => at >= needs && at < place);
  const back = perhapsBack(state, a, e, makes.filter(ran));
  if (!changed && (!writes || openWrites?.length === 0) && back.size === 0) return;
  if (writes) a.openWrites = [];
  judgeTurnsAgain(state);
  let named: Judged[] = (writes?.files ?? []).filter(ran).flatMap((write) => {
    const goes = write.movedFrom || write.change === 'delete';
    const did = goes ? (judged?.did(write) ?? 'open') : 'yes';
    return did === 'no' ? [] : { ...write, did };
  });
  // What was moved away and back is as it was, unless something changed it there.
  for (const one of named)
    if (named.some((back) => back.movedFrom === one.path && back.path === one.movedFrom))
      one.did = 'open';
  // What was removed is there again when a later step put a file in its place for sure.
  const madeAgain = ({ change, path, place }: Judged) =>
    named.filter(
      (one) =>
        change === 'delete' && one.change !== change && one.path === path && one.place > place,
    );
  const isMade = ({ movedFrom, did, place }: Judged) =>
    movedFrom ? did === 'yes' : judged?.hasPassed(place) === true;
  named = named.filter((write) => !madeAgain(write).some(isMade));
  let open = (writes?.unread ?? []).filter(ran).filter(mayWrite);
  // A step behind it may have made the file again, as an install does with its lock file.
  for (const write of named) {
    const isOwn = ownEntry(state.files, knownName(state, write.path))?.made === true;
    const mayUndo = ({ what }: UnreadWrite) =>
      write.movedFrom
        ? MOVES_BACK.test(what)
        : write.change === 'delete' &&
          mayMake(what, write.path) &&
          // A build makes its own output again, and not what the agent wrote here for a while.
          !(isOwn && /\bbuild\b/.test(what));
    const isUndone = makes.some((one) => one.place > write.place && mayUndo(one));
    if (write.did === 'yes' && (isUndone || madeAgain(write).length > 0)) write.did = 'open';
  }
  named = named.flatMap((write) => {
    // A folder went, or may have. Whether each file that the session knows in it lay there is not known.
    if (write.change === 'delete' && write.named?.endsWith('/')) {
      const isFile = ownEntry(state.files, knownName(state, write.path)) !== undefined;
      const files = isFile ? [] : filesBelow(state, write.path);
      if (files.length > 0 || (write.maybe && !isFile))
        return files.map((name) => ({ ...write, path: `${write.path}/${name}`, did: 'open' }));
    }
    const inside = write.movedFrom ? insideOfFolder(state, write, changed, steps) : [];
    if (inside.some(({ movedFrom }) => movedFrom)) return inside;
    const goes = write.movedFrom ?? write.path;
    const isPattern = write.pattern && !ownEntry(state.files, knownName(state, goes));
    if (!isPattern && !mayBeFolder(write)) return write;
    // Which files it stands for, or whether it is a folder, is not known.
    const what = isPattern
      ? `a command on ${write.named ?? goes}`
      : 'a command that moved a folder';
    open.push({ what, place: write.place });
    return inside;
  });
  if (e.agentId === undefined && e.kind === 'tool.completed') {
    if (changed) {
      if (!state.listsChanges) takeBackGuesses(state, a);
      state.listsChanges = true;
    }
    // A tool that lists what a command changed, and lists nothing here, saw no change. It leaves the
    // list out after an error, in a helper, and where Git moved the files.
    else if (
      state.listsChanges &&
      !open.some(({ what }) => BY_GIT.test(what)) &&
      !goesOnElsewhere(state, a)
    )
      open = open.filter(({ guess }) => !guess);
  }
  if (changed) {
    const recorded = new Set(changed.files.map(({ path }) => withoutPrivate(path)));
    const isListed = ({ path }: CommandWrite) => recorded.has(withoutPrivate(path));
    const root = (a.input.kind === 'command' && a.input.cwd) || state.cwd;
    // When the record holds every change here, another one wrote nothing new, or was put back.
    const holdsAll = (path: string) => changed.complete && root && isWithinFolder(root, path);
    named = named.filter((write) => isListed(write) || !holdsAll(write.path));
    const left = applyRecorded(state, a, e, log, turn, changed, named, open);
    named = named.filter((write) => !isListed(write));
    if (changed.complete) open = open.filter(({ what }) => BY_GIT.test(what));
    const more = (changed.more ?? 0) + left;
    if (more > 0)
      open.push({
        what: `a command that changed ${more} more file${more === 1 ? '' : 's'}`,
        place: a.reading?.lastWorkingStep ?? 0,
      });
  }

  const restores = makes.filter(ran).findLast(({ what }) => RESTORES.test(what));
  if (restores)
    for (const { file, old } of movedSinceCommit(state, a)) {
      named.push({ path: old, change: 'update', place: restores.place, did: 'open', again: true });
      back.set(file, restores.place);
    }

  const isOutput = outputsOf(state, a);
  const maybe: Array<{ what: string; path: string; place: number; goes?: true }> = [];
  const touched: Array<{ file: FileState; verb: string }> = [];
  /** Names that a file may have left or taken. What comes after it is told again with it. */
  const undecided = new Set<string>();
  const isRecorded = (name: string) => {
    const file = ownEntry(state.files, name);
    return file !== undefined && !file.inferred;
  };
  const changedNow = (file: FileState, place: number) =>
    Object.assign(file, {
      lastChangedAt: e.ts,
      lastChangeSeq: e.seq,
      lastCallId: a.callId,
      lastChangePlace: place,
      lastAgentId: e.agentId,
    });
  /** A file that was gone and that this step names as one that it writes. */
  const comesBack = (file: FileState, write: Judged) => {
    if (e.ts < file.lastChangedAt) return;
    // The record will tell how the step went.
    if (isEarly(e)) a.openWrites?.push(write);
    else if (isMade(write) || (!judged && passedAsLast(a, e, write.place))) {
      isThere(state, file);
      back.delete(file);
    } else if (mayWrite(write)) {
      isThere(state, file);
      back.set(file, write.place);
    }
  };
  for (const write of named) {
    const from = write.movedFrom && knownName(state, write.movedFrom);
    const path = knownName(state, write.path);
    const isUndecided = !write.again && (undecided.has(from || path) || undecided.has(path));
    const isOpen = write.did === 'open';
    if (isOpen && !isEarly(e) && from && movesBack(state, a, e, from, path)) {
      maybe.push({ what: 'a command', path, place: write.place, goes: true });
      continue;
    }
    if ((isOpen && !write.again) || write.did === 'missing') {
      // A move that may have happened may also have replaced the file that was there.
      const names = [from || path, ...(isOpen ? [path] : [])];
      const told = names.filter((name) => (isOpen && isEarly(e)) || isRecorded(name));
      for (const name of new Set(told)) {
        const goes = name === (from || path) ? { goes: true as const } : {};
        maybe.push({ what: 'a command', path: name, place: write.place, ...goes });
      }
      const there = from ? ownEntry(state.files, path) : undefined;
      if (isOpen && !isEarly(e) && there?.gone) comesBack(there, write);
      if (told.length > 0 || isUndecided) {
        a.openWrites?.push(write);
        undecided.add(from || path).add(path);
        continue;
      }
      if (write.did === 'missing') continue;
      if (!from) maybe.push({ what: 'a command', path, place: write.place, goes: true });
    } else if (isUndecided) a.openWrites?.push(write);
    const moved = write.did === 'yes';
    const recorded = moved && from && from !== path && isRecorded(from);
    if (from && from !== path) {
      if (moved) renameFile(state, from, path, e.ts);
      else if (ownEntry(state.files, from))
        maybe.push({ what: 'a command', path: from, place: write.place });
    }
    const existing = ownEntry(state.files, path);
    const removed = write.change === 'delete' && moved;
    if (existing?.made && removed) {
      if (e.ts >= existing.lastChangedAt) changedNow(existing, write.place);
      existing.gone = true;
      noteGone(state, existing);
      forgetEdits(state);
      continue;
    }
    if (existing && !existing.inferred && (removed || recorded) && e.ts >= existing.lastChangedAt) {
      // A file of the session that was moved or removed for certain is not the one that was checked.
      const change = removed ? 'delete' : 'move';
      existing.changeCount += 1;
      if (!existing.kinds.includes(change)) existing.kinds.push(change);
      changedNow(existing, write.place);
      noteFate(existing, change);
      if (removed) markRemovedUnknown(state, existing);
      noteGone(state, existing);
      noteEdit(state, existing);
      outdateRuns(state, existing);
      touched.push({ file: existing, verb: changeVerb(change) });
      continue;
    }
    if (existing && !existing.inferred) {
      // Words may be wrong: a branch not taken, a pattern that matched nothing. The record stands.
      maybe.push({ what: 'a command', path, place: write.place });
      if (existing.gone || back.has(existing)) comesBack(existing, write);
      continue;
    }
    // Only the command that wrote a file last can still leave it as it was.
    const last = existing && ownEntry(state.activities, existing.lastCallId);
    if (last && last !== a) last.filesBefore = last.filesBefore?.filter((one) => one.path !== path);
    if (e.source.channel === 'hook' && a.input.kind === 'command' && !a.input.cwd) {
      a.filesBefore ??= [];
      a.filesBefore.push({ path, ...(existing ? { file: structuredClone(existing) } : {}) });
    }
    const file: FileState = existing ?? {
      path,
      changeCount: 0,
      linesAdded: 0,
      linesRemoved: 0,
      kinds: [],
      firstChangedAt: e.ts,
      lastChangedAt: e.ts,
      lastChangeSeq: e.seq,
      lastCallId: a.callId,
      turnIds: [],
      inferred: true,
    };
    if (!existing) {
      setEntry(state.files, path, file);
      state.counters.filesChanged += 1;
    }
    file.changeCount += 1;
    file.linesUnknown = true;
    state.counters.linesUnknown = true;
    markRemovedUnknown(state, file);
    const change = isOpen ? 'update' : write.change;
    if (!file.kinds.includes(change)) file.kinds.push(change);
    if (e.ts >= file.lastChangedAt) {
      file.lastChangedAt = e.ts;
      file.lastChangeSeq = e.seq;
      file.lastCallId = a.callId;
      file.lastChangePlace = write.place;
      file.lastAgentId = e.agentId;
      noteFate(file, removed ? 'delete' : 'update', isOutput(write.path));
      file.lastHunks = undefined;
    } else if (e.ts < file.firstChangedAt) file.firstChangedAt = e.ts;
    if (turn && !file.turnIds.includes(turn.id)) file.turnIds.push(turn.id);
    if (turn && !turn.filesTouched.includes(path)) turn.filesTouched.push(path);
    noteGone(state, file);
    noteEdit(state, file);
    // Beside a recorded file, what only words name takes nothing away.
    if (!hasRecordedFile(state)) outdateRuns(state, file);
    touched.push({ file, verb: isOpen ? MAY_HAVE : changeVerb(change) });
  }
  const verb = touched.every((one) => one.verb === MAY_HAVE) ? MAY_HAVE : 'Changed';
  if (touched.length > TOLD_ALONE)
    log.add('what', `${verb} ${touched.length} files with a command`, 'inferred', {
      paths: touched.map(({ file }) => file.path),
    });
  else
    for (const { file, verb } of touched)
      log.add('what', `${verb} ${basename(file.path)} with a command`, 'inferred', {
        path: file.path,
        agentId: e.agentId,
      });

  // What a check writes itself, as a build does, is there when it ends, so its result holds for it.
  const command = a.input.kind === 'command' ? a.input.command : '';
  const checks = open.length + back.size > 0 ? checksOf(state, a) : [];
  const inTime = (at: number) => {
    const check = checks.findLast(({ place }) => place <= at);
    return check && !/[;&|\n]/.test(command.slice(check.place, at)) ? check.place - 1 : at;
  };
  for (const [file, place] of back)
    if (!file.gone && file.lastCallId !== a.callId)
      maybe.push({ what: 'a command', path: file.path, place: inTime(place), goes: true });
  const last = new Map(maybe.map((one) => [`${one.goes ?? ''} ${one.path}`, one]));
  const unread = [...open, ...last.values()].map(
    (one): UnreadChange => ({
      what: one.what,
      ...('path' in one ? { path: one.path } : {}),
      ...('guess' in one ? { guess: true as const } : {}),
      ...('goes' in one ? { goes: true as const } : {}),
      at: e.ts,
      seq: e.seq,
      callId: a.callId,
      place: 'path' in one ? one.place : inTime(one.place),
    }),
  );
  if (unread.length > 0) {
    const all = [...(state.unreadChanges ?? []), ...unread];
    // No check tells whether a file is still there, so what comes later does not push this out.
    const rest = new Set(all.filter(({ goes }) => !goes).slice(-MAX_UNREAD));
    const goes = new Set(all.filter((one) => one.goes).slice(-MAX_GOES));
    state.unreadChanges = all.filter((one) => rest.has(one) || goes.has(one));
    if (open.length > 0) state.counters.unreadChanges = (state.counters.unreadChanges ?? 0) + 1;
  }
}

const MAY_HAVE = 'May have changed';

interface Judged extends CommandWrite {
  did: DidWrite;
  /** A file of the session had this name before, and it may have it again. */
  again?: true;
}

/** A folder that was not there leads the rest of the command to other files than its words say. */
function followStrayed(state: RunState, a: Activity, strayed: Strayed): void {
  if (strayed.size === 0 || a.input.kind !== 'command' || !a.writes) return;
  if (!a.reading) {
    a.writes = commandWrites(a.input.command, a.input.cwd ?? (state.cwd || undefined), strayed);
    return;
  }
  // The text of a long command is not kept, so nobody knows which files its steps wrote there.
  const isAstray = ({ place, needs = place }: CommandWrite) =>
    [...strayed.keys()].some((at) => at < place && at < needs);
  const last = a.writes.files.findLast(isAstray);
  if (!last) return;
  a.writes = {
    ...a.writes,
    files: a.writes.files.filter((write) => !isAstray(write)),
    unread: [...a.writes.unread, { what: 'a command in another folder', place: last.place }],
  };
}

const NO_ENDING = /(?:^|\/)[^/.]+$/;

/** Whether a move is of a name that a folder has more often than a file: `src/pay`. */
const mayBeFolder = ({ path, movedFrom }: CommandWrite) =>
  movedFrom !== undefined &&
  [path, movedFrom].every((name) => NO_ENDING.test(name) && !looksLikeFile(name));

/** The names, seen from this folder, of the files of the session that lie in it. */
function filesBelow(state: RunState, folder: string): string[] {
  return Object.keys(state.files)
    .map((name) => (state.cwd && !name.startsWith('/') ? `${state.cwd}/${name}` : name))
    .filter((name) => name !== folder && isWithinFolder(folder, name))
    .map((name) => pathBelow(folder, name));
}

/**
 * The moves of single files that the move of a folder stands for, as far as the files are known. When
 * nobody knows where they are now, the files that went.
 */
function insideOfFolder(
  state: RunState,
  write: Judged,
  changed: CommandChanges | undefined,
  steps: readonly CommandStep[] | undefined,
): Judged[] {
  const from = write.movedFrom ?? '';
  if (ownEntry(state.files, knownName(state, from))) return [];
  // A folder of the new name takes it in, when it is still there.
  if (filesBelow(state, write.path).length > 0) return [];
  const added = (folder: string) =>
    (changed?.files ?? [])
      .filter(({ path, change }) => change === 'add' && isWithinFolder(folder, path))
      .map(({ path }) => pathBelow(folder, path))
      .filter((name) => name !== '');
  let to = write.path;
  // `mv src/old/ src/new/` moves it into the other folder, or gives it that name when there is none.
  const words = steps?.find(({ place }) => place === write.place)?.words ?? [];
  const [, target = ''] = words.filter((word) => !/^(?:-|git$|mv$)/.test(word));
  const outer = to.replace(/\/[^/]*$/, '');
  if (words.at(-1) === target && target.endsWith('/') && added(to).length === 0) {
    const isNew = ({ program, words, place }: CommandStep) =>
      program === 'mkdir' &&
      place < write.place &&
      words.some((word) => isSameFolder(word, target));
    if (added(outer).length > 0) to = outer;
    else if (filesBelow(state, outer).length === 0 && !steps?.some(isNew))
      return filesBelow(state, from).map((name) => {
        const path = `${from}/${name}`;
        const isOwn = ownEntry(state.files, knownName(state, path))?.made;
        // What was made here and went is not told, and this may lie in the other folder.
        const did = isOwn && write.did === 'yes' ? 'open' : write.did;
        return { path, change: 'delete', place: write.place, did };
      });
  }
  return [...new Set([...filesBelow(state, from), ...added(to)])].map((name) => ({
    ...write,
    path: `${to}/${name}`,
    movedFrom: `${from}/${name}`,
  }));
}

const isSameFolder = (a: string, b: string) => a.replace(/\/+$/, '') === b.replace(/\/+$/, '');

/** Forgets what was said of a command, and that anything was when nothing is left of it. */
function takeBack(state: RunState, callId: string, isWrong: (one: UnreadChange) => boolean): void {
  const all = state.unreadChanges ?? [];
  const kept = all.filter((one) => one.callId !== callId || !isWrong(one));
  if (kept.length === all.length) return;
  state.unreadChanges = kept;
  const isOpen = (one: UnreadChange) => one.callId === callId && one.path === undefined;
  if (all.some(isOpen) && !kept.some(isOpen))
    state.counters.unreadChanges = Math.max(0, (state.counters.unreadChanges ?? 0) - 1);
}

/**
 * The record of a command says that it ran in another folder than was known when its words were told,
 * so the files that they name lie there. They are told once more with the result of that record.
 */
export function ranInOtherFolder(state: RunState, a: Activity): void {
  if (!a.openWrites) return;
  takeBack(state, a.callId, ({ path }) => path !== undefined);
  for (const { path, file } of a.filesBefore ?? []) {
    const now = ownEntry(state.files, path);
    if (!now?.inferred || now.lastCallId !== a.callId) continue;
    if (file) {
      setEntry(state.files, path, file);
      noteGone(state, file);
    } else {
      delete state.files[path];
      state.counters.filesChanged -= 1;
    }
    for (const turn of state.turns)
      if (!file?.turnIds.includes(turn.id) && turn.filesTouched.includes(path))
        turn.filesTouched = turn.filesTouched.filter((name) => name !== path);
  }
  judgeTurnsAgain(state);
  judgeRunsAgain(state);
  a.openWrites = [...(a.writes?.files ?? [])];
}

/**
 * With the first list it is known that this tool gives one. The commands of the same turn before it
 * had none, so what was guessed of them did not happen, as it is for those that come later.
 */
function takeBackGuesses(state: RunState, a: Activity): void {
  const all = state.unreadChanges ?? [];
  const calls = new Set(all.flatMap(({ callId, guess }) => (guess ? [callId] : [])));
  for (const callId of calls) {
    const before = ownEntry(state.activities, callId);
    const open = all.filter((one) => one.callId === callId && one.path === undefined);
    if (before?.status !== 'completed' || before.agentId || !a.turnId || callId === a.callId)
      continue;
    if (before.turnId !== a.turnId || goesOnElsewhere(state, before)) continue;
    if (open.some(({ what }) => BY_GIT.test(what))) continue;
    takeBack(state, callId, ({ guess }) => guess === true);
  }
}

/**
 * Whether the agent's own tool tells every file that this command changed, so that no list of files
 * means that it changed none. `isListing`: at that time the tool was known to give one.
 */
export function tellsItsChanges(state: RunState, a: Activity, isListing: boolean): boolean {
  const changed = a.result?.kind === 'command' ? a.result.changed : undefined;
  if (changed) return changed.complete === true;
  return isListing && a.status === 'completed' && !a.agentId && !goesOnElsewhere(state, a);
}

/** Whether the list would miss what a command did: it goes on behind, or works in another folder. */
function goesOnElsewhere(state: RunState, a: Activity): boolean {
  if (a.input.kind !== 'command') return false;
  const { command, cwd, background } = a.input;
  if (background || /(?:^|[^&>\d<])&(?![&>\d])/.test(command)) return true;
  const project = state.worktree?.root ?? state.repoRoot ?? state.cwd;
  if (!project) return false;
  const moves = command.matchAll(/(?:^|[\s;&|(])(?:cd|pushd)\s+["']?([^\s"';&|)]+)/g);
  return [...moves].some(([, target = '']) => {
    const folder = resolveFolder(cwd || state.cwd, target);
    return folder === null || !isWithinFolder(project, folder);
  });
}

const checksOf = (state: RunState, a: Activity) =>
  a.input.kind === 'command'
    ? (a.reading?.checks.filter((check) => !check.script) ??
      plannedChecks(a.input.command, a.input.cwd || state.cwd))
    : [];

/** The place of the last step of a command that may have written a file its words do not name. */
function lastStepOf(state: RunState, a: Activity): number | undefined {
  if (a.reading || a.input.kind !== 'command') return a.reading?.lastWorkingStep;
  return lastWorkingStep(a.input.command, checksOf(state, a), a.writes);
}

/** A list has a moved file twice, once with all its lines removed and once with all of them added. */
function asMove(write: CommandWrite, added: FileChange, { files }: CommandChanges): FileChange {
  const old = withoutPrivate(write.movedFrom ?? '');
  const removed = files.find((one) => one.change === 'delete' && withoutPrivate(one.path) === old);
  if (!removed || added.change !== 'add') return added;
  const more = added.linesAdded - removed.linesRemoved;
  const { linesUnknown, hunks, ...rest } = added;
  const same = write.change === 'move' && more === 0 && !linesUnknown && !removed.linesUnknown;
  return {
    ...rest,
    change: 'move',
    linesAdded: Math.max(0, more),
    linesRemoved: Math.max(0, -more),
    ...(same ? {} : { linesUnknown: true as const }),
  };
}

const SNAPSHOT = /\.snap$|(?:^|\/)(?:__(?:image_)?snapshots__|[^/]+-snapshots)\//;

/** Tells the files into which a check of this command printed or reported. */
function outputsOf(state: RunState, a: Activity): (path: string) => boolean {
  if (a.input.kind !== 'command') return () => false;
  if (!a.reading && !MAY_PRINT.test(a.input.command)) return () => false;
  const outputs = a.reading?.outputs ?? checkOutputs(a.input.command, checksOf(state, a));
  return (path) => outputs.some((file) => path === file || path.endsWith(`/${file}`));
}
const MAY_PRINT = />|\btee\b|\s-/;

/** A file of the same name that the words place elsewhere, as behind a link, may be this one. */
function asLateAs(
  lastStep: number | undefined,
  named: readonly CommandWrite[],
  path: string,
): number | undefined {
  const alike = named.filter((write) => basename(write.path) === basename(path));
  const places = [lastStep, ...alike.map(({ place }) => place)].filter((one) => one !== undefined);
  return places.length > 0 ? Math.max(...places) : undefined;
}

/** It changes or removes what is there, as a formatter does. */
const MAKES_NOTHING =
  /\b(?:clean|delete|rm|rimraf|sed|fix|format|fmt|lint)\b|--write\b|^a command /;
const A_TEST_RUN = 'a test run';

/** Whether a step can make a file again that is gone. Tests write the snapshots that are missing. */
const mayMake = (what: string, path: string) =>
  what === A_TEST_RUN ? SNAPSHOT.test(path) : !MAKES_NOTHING.test(what);

/** Work whose files are Git's and not the agent's. A patch is the agent's. */
const BY_GIT = /^git (?!rm|restore|apply)/;
/** Git can put files back under the names that they had. */
const MOVES_BACK = /^git (?!rm|apply)/;

/**
 * The files that went in an earlier call and that a step of this one may have made again, each with
 * the place of that step. From here on nobody says that they are gone.
 */
function perhapsBack(
  state: RunState,
  a: Activity,
  e: StoredEvent,
  makes: readonly UnreadWrite[],
): Map<FileState, number> {
  const back = new Map<FileState, number>();
  // A list of the changed files has such a file, unless Git brought it.
  const steps = tellsItsChanges(state, a, state.listsChanges === true)
    ? makes.filter(({ what }) => MOVES_BACK.test(what))
    : makes;
  if (steps.length === 0) return back;
  for (const file of goneFiles(state)) {
    if (file.lastCallId === a.callId || file.lastChangedAt > e.ts) continue;
    const step = steps.findLast(({ what }) => mayBringBack(state, file, what));
    if (!step) continue;
    isThere(state, file);
    back.set(file, step.place);
  }
  return back;
}

function mayBringBack(state: RunState, file: FileState, what: string): boolean {
  if (!mayMake(what, file.path)) return false;
  // What the session made itself is known to Git when a commit has seen it, and to no other program.
  if (file.made)
    return (
      MOVES_BACK.test(what) &&
      state.git.commits.some(({ at }) => at >= file.firstChangedAt && at < file.lastChangedAt)
    );
  // A command often removes what a build or an install makes anew, and an edit tool removes code.
  const removed = ownEntry(state.activities, file.lastCallId);
  return MOVES_BACK.test(what) || removed?.input.kind === 'command';
}

interface Move {
  from: string;
  to: string;
  call: Activity;
}

/** What the calls before this one moved, the last move first. */
function movesBefore(state: RunState, a: Activity): Move[] {
  return state.activityOrder.toReversed().flatMap((id) => {
    const call = ownEntry(state.activities, id);
    if (!call || call === a) return [];
    const byTool = call.result?.kind === 'fileChanges' ? call.result.changes : [];
    return [...byTool, ...(call.writes?.files ?? [])]
      .flatMap(({ path, movedFrom }) => (movedFrom ? { from: movedFrom, to: path, call } : []))
      .toReversed();
  });
}

/** The names that a file had before, the last one first, each with the call that took it away. */
function namesBefore(state: RunState, moves: readonly Move[], path: string) {
  let now = resolveFolder(state.cwd, path) ?? path;
  return moves.flatMap(({ from, to, call }) => {
    if (!isWithinFolder(to, now)) return [];
    const rest = pathBelow(to, now);
    now = rest === '' ? from : `${from}/${rest}`;
    return { name: knownName(state, now), call };
  });
}

/**
 * Takes a move back that a later one may have undone: the file is told under its old name again. It
 * says whether it did.
 */
function movesBack(state: RunState, a: Activity, e: StoredEvent, from: string, to: string) {
  const file = ownEntry(state.files, from);
  if (!file?.kinds.includes('move') || ownEntry(state.files, to)) return false;
  const names = namesBefore(state, movesBefore(state, a), from).map(({ name }) => name);
  if (!names.includes(to)) return false;
  renameFile(state, from, to, e.ts);
  if (names.at(-1) === to) dropKind(file, 'move');
  return true;
}

/** Git puts the last commit back over what came after it. */
const RESTORES = /^git (?:checkout|reset|restore|stash)$/;

/** The files that were moved after the last commit, each with the name that it has there. */
function movedSinceCommit(state: RunState, a: Activity): Array<{ file: FileState; old: string }> {
  const { commits } = state.git;
  const files = Object.values(state.files).filter(
    ({ kinds, lastCallId }) => kinds.includes('move') && lastCallId !== a.callId,
  );
  const moves = files.length > 0 ? movesBefore(state, a) : [];
  return files.flatMap((file) => {
    const isCommitted = ({ callId, endedAt = '' }: Activity) =>
      commits.some((one) => one.callId === callId || one.at > endedAt);
    const names = namesBefore(state, moves, file.path).filter(({ call }) => !isCommitted(call));
    const old = names.at(-1)?.name;
    // Git does not know a file that was made here before a commit has seen it.
    const isKnown = !file.made || commits.some(({ at }) => at >= file.firstChangedAt);
    return old && isKnown && !ownEntry(state.files, old) ? [{ file, old }] : [];
  });
}

function dropKind(file: FileState, dropped: FileChangeKind): void {
  const kinds = file.kinds.filter((kind) => kind !== dropped);
  file.kinds = kinds.length > 0 ? kinds : ['update'];
}

/** Takes back that a file is gone. */
function isThere(state: RunState, file: FileState): void {
  delete file.gone;
  dropKind(file, 'delete');
  judgeTurnsAgain(state);
  if (!file.made) return;
  // A file that was made here and went was not counted.
  forgetEdits(state);
  outdateRuns(state, file);
}

const HERE_TEXT = /(<<-?\s*(['"]?)(\w+)\2[^\n]*)\n[\s\S]*?\n[ \t]*\3(?=\n|$)/g;

/** Whether the step at this place is the last one of a command that passed, so that it passed too. */
function passedAsLast(a: Activity, e: StoredEvent, place: number): boolean {
  if (a.reading || a.input.kind !== 'command' || e.kind !== 'tool.completed') return false;
  const { result, isError } = e;
  if (isError || result.kind !== 'command' || result.interrupted || result.timedOut) return false;
  const { observation, code } = result.exit;
  if (observation !== 'inferred-success' && !(observation === 'explicit' && code === 0))
    return false;
  const { command } = a.input;
  const rest = command.slice(place).replace(HERE_TEXT, '$1');
  return !/\|\||!/.test(command.slice(0, place)) && !/[;|\n]|(?<![&>])&(?![&>])/.test(rest);
}

/** Gives the number of files that Git or the agent may have changed, and that nobody can tell. */
function applyRecorded(
  state: RunState,
  a: Activity,
  e: StoredEvent,
  log: ChangeLog,
  turn: Turn | undefined,
  changed: CommandChanges,
  named: readonly CommandWrite[],
  open: readonly UnreadWrite[],
): number {
  const words = new Map(named.map((write) => [withoutPrivate(write.path), write]));
  const moved = new Set(named.flatMap(({ movedFrom }) => movedFrom ?? []).map(withoutPrivate));
  const command = a.input.kind === 'command' ? a.input : undefined;
  const lastStep = lastStepOf(state, a);
  // A new snapshot holds what the check saw, so its own result is about it.
  const lastCheck = checksOf(state, a).at(-1)?.place;
  const ofCheck = (path: string) =>
    lastCheck !== undefined && SNAPSHOT.test(path) ? lastCheck - 1 : undefined;
  const byGit = open.some(({ what }) => BY_GIT.test(what));
  const besideGit =
    byGit &&
    command !== undefined &&
    (a.reading?.worksBesideGit ?? worksBesideGit(command.command, checksOf(state, a)));
  const isOutput = outputsOf(state, a);
  let left = 0;
  const alone = changed.files.length <= TOLD_ALONE;
  const quiet = new ChangeLog(state.sessionId, e);
  const paths: string[] = [];
  for (const record of changed.files) {
    const write = words.get(withoutPrivate(record.path));
    if (!write && moved.has(withoutPrivate(record.path))) continue;
    const path = knownName(state, record.path);
    const known = ownEntry(state.files, path);
    if (!write && byGit) {
      if (!besideGit) continue;
      if (!known) {
        left += 1;
        continue;
      }
    }
    let change: FileChange = { ...record, path };
    if (write?.movedFrom)
      change = {
        ...asMove(write, record, changed),
        path,
        movedFrom: knownName(state, write.movedFrom),
      };
    const others = changed.shared && !write;
    if (others) {
      // Another command or an edit may have made it, and then its own record counts the lines.
      if (known && known.lastChangedAt >= a.startedAt) continue;
      change = { ...change, linesAdded: 0, linesRemoved: 0, linesUnknown: true };
    }
    // Without a step that writes, a person may have made it while the checks ran.
    const place =
      write?.place ?? (others ? undefined : (asLateAs(lastStep, named, path) ?? ofCheck(path)));
    const printed = isOutput(path);
    applyFileChange(state, a, change, e, alone ? log : quiet, turn, { place, printed });
    if (others && !known) {
      const file = ownEntry(state.files, path);
      if (file) Object.assign(file, { inferred: true, shared: true });
      forgetEdits(state);
    }
    paths.push(path);
  }
  if (!alone && paths.length > 0)
    log.add('what', `Changed ${paths.length} files with a command`, 'observed', { paths });
  return left;
}
