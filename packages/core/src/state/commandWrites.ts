import type { CommandChanges, FileChange, StoredEvent } from '@salidium/protocol';
import {
  type CommandStep,
  type CommandWrite,
  commandWrites,
  type Strayed,
  stepsOf,
  type UnreadWrite,
} from '../shell/commandWrites.ts';
import { type MakesAgain, SNAPSHOT } from '../shell/makesAgain.ts';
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
  dirnameOf,
  dropKind,
  filesThatLeft,
  keepLinesOf,
  knownName,
  markRemovedUnknown,
  noteFate,
  noteLeft,
  noteMovedTest,
  noteTestLost,
  renameFile,
  restoreMovedTest,
} from './fileChanges.ts';
import { isTestDir, isTestInside, isWithinTestDir } from './fileGroups.ts';
import {
  AGAIN,
  comeBackFrom,
  dropOldNames,
  ELSEWHERE,
  fateOf,
  goneAgain,
  inFull,
  isFolder,
  isKnownToGit,
  isMadeBehind,
  isThere,
  MOVED_FOLDER,
  namesBefore,
  readAgain,
  readOnceMore,
  settle,
  settleThere,
  TOOK_FILES,
  tookAway,
  wasMoved,
  whatIsShown,
  whatMayBeBack,
} from './filesBack.ts';
import { ownEntry, setEntry } from './keyedRecord.ts';
import type { Activity, FileState, RunState, Turn, UnreadChange } from './runState.ts';
import { judgeTurnsAgain } from './settledTurns.ts';

export { knownName } from './fileChanges.ts';

const MAX_UNREAD = 50;
const MAX_FATES = 1000;
/** Up to this many files a command changed are told one by one. */
const TOLD_ALONE = 5;

/**
 * Files that a command is recorded to have changed, and that another session in the same folder may
 * have changed in that time. One that the session changed before is as it left it then.
 */
export function markShared(state: RunState, callId: string, paths: readonly string[]): void {
  const call = ownEntry(state.activities, callId);
  if (call) call.besides = [...new Set([...(call.besides ?? []), ...paths])];
  const isMarked = (file: FileState, path: string) =>
    !file.shared && ownEntry(state.activities, file.lastCallId)?.besides?.includes(path);
  let marked = false;
  for (const path of paths) {
    let file: FileState | undefined = ownEntry(state.files, knownName(state, path));
    if (file?.lastCallId !== callId) continue;
    // The marks of two commands can both come after the second one, in any order.
    while (file && isMarked(file, path)) {
      const before: FileState | undefined = file.before;
      if (before) {
        setEntry(state.files, before.path, before);
        noteLeft(state, before);
      } else if (file.changeCount === 1) Object.assign(file, { inferred: true, shared: true });
      else break;
      marked = true;
      file = before;
    }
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
  const changed = changedBy(e);
  const { openWrites } = a;
  const runs = state.verifications.filter((run) => run.callId === a.callId);
  const isBehind = a.input.kind === 'command' && a.input.background === true;
  // Which steps passed matters too when only what is there again depends on it.
  const isAsked =
    filesThatLeft(state).length > 0 || state.unreadChanges?.some(({ goes }) => goes) === true;
  const read = a.writes ?? (isAsked ? readAgain(a, state) : undefined);
  const all = read?.steps || !isAsked ? undefined : allSteps(state, a);
  const steps = (read?.steps ?? all?.steps)?.map((step) =>
    // What a command in the background prints is not in its record.
    isBehind ? { ...step, mute: true as const } : step,
  );
  const judged = steps && judgeCommand(steps, withoutOthersQuestions(e, steps));
  if (judged && !openWrites) followStrayed(state, a, judged.strayed);
  const writes = openWrites ? { files: openWrites, unread: [] } : a.writes;
  const mayWrite = ({ place }: { place: number }) => judged?.mayWrite(place) !== false;
  /** Files that the record before this one has told already. */
  let dropped = new Set<string>();
  if (openWrites) {
    goneAgain(state, a);
    dropped = dropOldNames(state, a);
    readOnceMore(state, a);
    const names = openWrites.flatMap(({ path, movedFrom = path }) => [path, movedFrom]);
    const told = new Set(names.map((name) => knownName(state, name)));
    const places = new Set(openWrites.map(({ place }) => place));
    const isOfFolder = ({ what, place }: UnreadChange) =>
      what.startsWith('a command ') &&
      openWrites.some((one) => one.place === place && (one.pattern || mayBeFolder(one)));
    takeBack(state, a.callId, (one) =>
      one.path ? told.has(one.path) || places.has(one.place) : !mayWrite(one) || isOfFolder(one),
    );
  }
  const passed = (place: number) => judged?.hasPassed(place) === true;
  const shown = whatIsShown(state, a, { ...read, ...all, steps }, printedBy(e), passed);
  const { isGone } = shown;
  if (isGone) settle(state, isGone);
  settleThere(state, a, shown);
  // What waits for a check that failed did not run.
  const failed = runs
    .filter((run) => !run.others)
    .filter((run) => run.outcome === 'fail' || run.caveats.includes('not-started'))
    .filter((run) => !run.caveats.includes('exit-masked'))
    .flatMap((run) => (run.place === undefined ? [] : [run.place]));
  const ran = ({ place, needs }: { place: number; needs?: number }) =>
    needs === undefined || !failed.some((at) => at >= needs && at < place);
  const makes = stepsThatMake(state, a, e, read?.makes ?? [], steps)
    .filter(mayWrite)
    .filter(ran);
  // Whether a step passed that reads a file is in the better record.
  if (isEarly(e) && all?.shows?.length) a.openWrites = [];
  if (!changed && !writes && makes.length === 0) return;
  // The better record can say that such a step did not run.
  if (writes || isEarly(e)) a.openWrites = [];
  judgeTurnsAgain(state);
  const known = (writes?.files ?? []).map((write): Judged => {
    const goes = write.movedFrom || write.change === 'delete';
    return { ...write, did: !ran(write) ? 'no' : goes ? (judged?.did(write) ?? 'open') : 'yes' };
  });
  // A command that is not known to have run at all tells nothing for sure.
  if (!isEarly(e))
    correctWrites(
      state,
      a,
      known.flatMap((write) => {
        if (write.did === 'yes') return [];
        return [[write, write.did === 'open' ? { doubtful: true } : { failed: true }]];
      }),
    );
  let named = known.flatMap((write): Judged[] => {
    const { did } = write;
    const goes = write.movedFrom || write.change === 'delete';
    if (did === 'no' || (write.aside && !isOfSession(state, a, write))) return [];
    const isOpen = goes && did === 'yes' && (write.doubtful || write.aside);
    return [{ ...write, did: isOpen ? 'open' : did }];
  });
  let open = (writes?.unread ?? []).filter(ran).filter(mayWrite);
  // Which files a step behind it brings is not known, so a move before a step of Git is not proven.
  const later = (a.writes?.unread ?? []).filter(ran).filter(mayWrite);
  named = named.map((write) =>
    write.movedFrom && later.some((one) => one.place > write.place && BY_GIT.test(one.what))
      ? inDoubt(write)
      : write,
  );
  /** One of the steps that write this file is enough. */
  const someStep = ({ place, tries = [] }: Judged, isIt: (place: number) => boolean) =>
    isIt(place) || tries.some((one) => isIt(one.place));
  const isMade = (write: Judged) =>
    write.movedFrom
      ? write.did === 'yes'
      : !write.unproven && !write.again && someStep(write, passed);
  const inFolders = (write: Judged, before: readonly Judged[]) =>
    eachFile(state, a, write, before, changed, steps);
  const each = fileByFile(named, inFolders, isMade);
  named = each.files;
  open.push(...each.unread);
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

  const isOutput = outputsOf(state, a);
  let maybe: Array<{ what: string; path: string; place: number; goes?: true }> = [];
  /** Files that went and may be there again, each with the step that may have done it. */
  const back = new Map<FileState, number>();
  const touched: Array<{ file: FileState; verb: string }> = [];
  /** Names that a file may have left or taken. What comes after it is told again with it. */
  const undecided = new Set<string>();
  const isRecorded = (name: string) => {
    const file = ownEntry(state.files, name);
    return file !== undefined && !file.inferred;
  };
  const changedNow = (file: FileState, place: number) => {
    keepLinesOf(file, a.callId);
    return Object.assign(file, {
      lastChangedAt: e.ts,
      lastChangeSeq: e.seq,
      lastCallId: a.callId,
      lastChangePlace: place,
      lastAgentId: e.agentId,
    });
  };
  const mayGo = (path: string) => maybe.some((one) => one.goes && one.path === path);
  /** Whether this file may have gone, by this command or since its last change. */
  const isDoubted = (file: FileState) => mayGo(file.path) || fateOf(state, file) !== undefined;
  /** Whether a step behind this place has moved it when the record before this one was told. */
  const movesLater = (name: string, at: number) =>
    openWrites?.some(
      ({ path, movedFrom, place }) =>
        place > at &&
        movedFrom &&
        knownName(state, movedFrom) === name &&
        isRecorded(knownName(state, path)),
    ) === true;
  const mayHaveWritten = (place: number) =>
    mayWrite({ place }) && judged?.hasFailed(place) !== true;
  /** A step that writes this file for sure, or that may have made it again. */
  const comesBack = (file: FileState, write: Judged) => {
    if (e.ts < file.lastChangedAt) return;
    if (isGone?.(inFull(state, file.path), a.callId, write.place)) return;
    if (isMade(write)) {
      if (file.gone) isThere(state, file);
      back.delete(file);
      const isOver = (one: { path?: string; goes?: true }) => one.goes && one.path === file.path;
      maybe = maybe.filter((one) => !isOver(one));
      if (state.unreadChanges?.some(isOver))
        state.unreadChanges = state.unreadChanges.filter((one) => !isOver(one));
    } else if (someStep(write, mayHaveWritten)) {
      if (file.gone || isEarly(e)) a.openWrites?.push(write);
      if (!file.gone) return;
      isThere(state, file);
      back.set(file, write.place);
    }
  };
  const tell = (write: Judged) => {
    const from = write.movedFrom && knownName(state, write.movedFrom);
    const path = knownName(state, write.path);
    const existing = ownEntry(state.files, path);
    // `sed -i` makes no file that is not there.
    if (write.edits && existing?.gone && !isMade(write)) {
      if (isEarly(e)) a.openWrites?.push(write);
      return;
    }
    const isUndecided = !write.again && (undecided.has(from || path) || undecided.has(path));
    const isOpen = write.did === 'open';
    if (isOpen && !isEarly(e) && from && movesBack(state, a, e, from, path, write.place)) {
      maybe.push({ what: 'a command', path, place: write.place, goes: true });
      return;
    }
    if ((isOpen && !write.again) || write.did === 'missing') {
      // A move that may have happened may also have replaced the file that was there.
      const names = [from || path, ...(isOpen ? [path] : [])];
      const told = names.filter(
        (name) => (isOpen && isEarly(e)) || isRecorded(name) || movesLater(name, write.place),
      );
      for (const name of new Set(told)) {
        const goes = name === (from || path) ? { goes: true as const } : {};
        maybe.push({ what: 'a command', path: name, place: write.place, ...goes });
      }
      if (isOpen && from && existing?.gone) comesBack(existing, write);
      if (told.length > 0 || isUndecided) {
        a.openWrites?.push(write);
        undecided.add(from || path).add(path);
        return;
      }
      if (write.did === 'missing') return;
      if (!from) maybe.push({ what: 'a command', path, place: write.place, goes: true });
    } else if (isUndecided) a.openWrites?.push(write);
    tellFile(write, path, from);
  };
  const sameResolved = (left: string, right: string) =>
    (resolveFolder(state.cwd || undefined, left) ?? left) ===
    (resolveFolder(state.cwd || undefined, right) ?? right);
  const tellFile = (write: Judged, path: string, from: string | undefined) => {
    const isOpen = write.did === 'open';
    const moved = write.did === 'yes';
    const recorded = moved && from && from !== path && isRecorded(from);
    let isHome = false;
    let mayBeLost = false;
    let wasMade = false;
    if (from && from !== path) {
      const file = ownEntry(state.files, from);
      wasMade = file?.made === true;
      if (moved && file) {
        // What moved was there, and it lies now where another file may have gone.
        for (const one of [file, ownEntry(state.files, path)]) if (one?.gone) isThere(state, one);
        // That it may have gone goes along with its folder. A move of the file itself has found it.
        mayBeLost = isDoubted(file) && basename(write.named ?? '') !== basename(from);
        if (mayBeLost) maybe.push({ what: 'a command', path, place: write.place, goes: true });
        isHome =
          file.kinds.includes('move') &&
          namesBefore(state, a, from, write.place).at(-1) === inFull(state, path);
        renameFile(state, from, path, e.ts);
      } else if (moved && mayGo(from)) {
        // Its row has the new name already.
        maybe.push({ what: 'a command', path, place: write.place, goes: true });
        return;
      } else if (file) maybe.push({ what: 'a command', path: from, place: write.place });
    }
    const existing = ownEntry(state.files, path);
    const removed = write.change === 'delete' && moved;
    if (existing?.made && removed) {
      if (e.ts >= existing.lastChangedAt) changedNow(existing, write.place);
      existing.gone = true;
      noteLeft(state, existing);
      forgetEdits(state);
      return;
    }
    if (existing && !existing.inferred && (removed || recorded) && e.ts >= existing.lastChangedAt) {
      // A file of the session that was moved or removed for certain is not the one that was checked.
      const change = removed ? 'delete' : 'move';
      existing.changeCount += 1;
      if (!existing.kinds.includes(change)) existing.kinds.push(change);
      if (isHome) dropKind(existing, 'move');
      changedNow(existing, write.place);
      noteFate(existing, change);
      if (removed) markRemovedUnknown(state, existing);
      noteLeft(state, existing);
      noteEdit(state, existing);
      if (recorded && from) noteMovedTest(state, existing, from, path, wasMade);
      outdateRuns(state, existing);
      touched.push({ file: existing, verb: changeVerb(change) });
      return;
    }
    if (existing && !existing.inferred) {
      if (moved && from && from !== path) {
        const before = existing.testLost;
        noteMovedTest(state, existing, from, path, wasMade);
        if (existing.testLost !== before) outdateRuns(state, existing);
      } else if (
        moved &&
        write.outOf &&
        existing.testLost &&
        existing.testLost.kind !== 'skipped' &&
        (!existing.testLost.folder ||
          (existing.testLost.into !== undefined &&
            sameResolved(write.outOf, existing.testLost.into))) &&
        (existing.testLost.folder ? isTestDir(state.cwd, path) : isTestInside(state.cwd, path))
      ) {
        if (existing.testLost.folder) existing.wasThere = true;
        restoreMovedTest(existing, path);
      }
      // Words may be wrong: a branch not taken, a pattern that matched nothing. The record stands.
      maybe.push({ what: 'a command', path, place: write.place });
      if (!mayBeLost && (existing.gone || isDoubted(existing))) comesBack(existing, write);
      return;
    }
    // Only the command that wrote a file last can still leave it as it was.
    const last = existing && ownEntry(state.activities, existing.lastCallId);
    if (last && last !== a) last.filesBefore = last.filesBefore?.filter((one) => one.path !== path);
    if (e.source.channel === 'hook' && a.input.kind === 'command' && !a.input.cwd) {
      a.filesBefore ??= [];
      a.filesBefore.push({ path, ...(existing ? { file: structuredClone(existing) } : {}) });
    }
    if (existing?.gone && !removed) comesBack(existing, write);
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
      if (
        write.edits &&
        (state.cwd === '' ||
          isWithinFolder(state.cwd, resolveFolder(state.cwd || undefined, path) ?? path))
      )
        file.wasThere = true;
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
      delete file.linesOf;
    } else if (e.ts < file.firstChangedAt) file.firstChangedAt = e.ts;
    if (turn && !file.turnIds.includes(turn.id)) file.turnIds.push(turn.id);
    if (turn && !turn.filesTouched.includes(path)) turn.filesTouched.push(path);
    if (moved && from && from !== path) noteMovedTest(state, file, from, path, wasMade);
    else if (
      moved &&
      write.outOf &&
      file.testLost &&
      file.testLost.kind !== 'skipped' &&
      (!file.testLost.folder ||
        (file.testLost.into !== undefined && sameResolved(write.outOf, file.testLost.into))) &&
      (file.testLost.folder ? isTestDir(state.cwd, path) : isTestInside(state.cwd, path))
    ) {
      if (file.testLost.folder) file.wasThere = true;
      restoreMovedTest(file, path);
    }
    noteLeft(state, file);
    noteEdit(state, file);
    // Beside a recorded file, what only words name takes nothing away.
    if (!hasRecordedFile(state)) outdateRuns(state, file);
    if (!dropped.has(path)) touched.push({ file, verb: isOpen ? MAY_HAVE : changeVerb(change) });
  };
  const movedTests = new Set<string>();
  const allWrites = a.writes?.files ?? [];
  const alreadyNamed = (write: CommandWrite) =>
    named.some(
      (one) =>
        one.place === write.place &&
        (one.path === write.path ||
          (write.movedFrom !== undefined &&
            one.movedFrom !== undefined &&
            isWithinFolder(write.movedFrom, one.movedFrom))),
    );
  const folderMove = (write: CommandWrite) => {
    if (write.aside && write.into !== undefined && write.change === 'delete')
      return { from: write.path, into: write.into, aside: true as const };
    if (write.change === 'move' && write.movedFrom !== undefined && !alreadyNamed(write))
      return { from: write.movedFrom, into: write.path, aside: false as const };
    return undefined;
  };
  const asideTests = isEarly(e)
    ? []
    : allWrites.flatMap((write) => {
        const move = folderMove(write);
        if (!move || sameResolved(move.from, move.into)) return [];
        const isLostFile =
          move.aside && isTestInside(state.cwd, move.from) && !isTestInside(state.cwd, move.into);
        const isLostDir =
          isTestDir(state.cwd, move.from) &&
          !isTestInside(state.cwd, move.from) &&
          !isWithinTestDir(state.cwd, move.into);
        return isLostFile || isLostDir ? [{ write, ...move }] : [];
      });
  const returningFolders = isEarly(e)
    ? []
    : allWrites.filter((write) => {
        if (write.change !== 'move' || write.movedFrom === undefined || alreadyNamed(write))
          return false;
        if (
          isWithinTestDir(state.cwd, write.movedFrom) ||
          !isTestDir(state.cwd, write.path) ||
          isTestInside(state.cwd, write.path)
        )
          return false;
        const lost = ownEntry(state.files, knownName(state, write.path))?.testLost;
        return (
          lost?.folder === true &&
          lost.kind !== 'skipped' &&
          lost.into !== undefined &&
          sameResolved(write.movedFrom, lost.into) &&
          ran(write)
        );
      });
  if (asideTests.length > 0 || returningFolders.length > 0) {
    const places = new Set([
      ...asideTests.map(({ write }) => write.place),
      ...returningFolders.map((write) => write.place),
    ]);
    const moveJudged = steps
      ? judgeCommand(
          steps.map((step) =>
            step.maybe &&
            places.has(step.place) &&
            /^(?:mv|git mv)$/.test(step.program) &&
            !step.words.some(
              (word) =>
                /[*?[\]]/.test(word) ||
                /^-[a-zA-Z]*[niI]|^--(?:no-clobber|interactive)$/.test(word),
            )
              ? { ...step, maybe: undefined }
              : step,
          ),
          withoutOthersQuestions(e, steps),
        )
      : undefined;
    const movedAtPlace = new Map<string, number>();
    for (const { write, from, into, aside } of asideTests) {
      const did = !ran(write) ? 'no' : (moveJudged?.did(write) ?? 'open');
      if (did !== 'yes') continue;
      const returned = allWrites.some(
        (other) =>
          other.place > write.place &&
          other.path === from &&
          (other.outOf === into || other.movedFrom === into) &&
          ran(other) &&
          (moveJudged?.did(other) ?? judged?.did(other)) === 'yes',
      );
      if (returned) continue;
      const path = knownName(state, from);
      const existing = ownEntry(state.files, path);
      if (existing?.made || (existing?.inferred && !existing.wasThere && !existing.testLost))
        continue;
      const isFolder = isTestDir(state.cwd, from) && !isTestInside(state.cwd, from);
      const kind =
        !aside &&
        dirnameOf(resolveFolder(state.cwd || undefined, from) ?? from) ===
          dirnameOf(resolveFolder(state.cwd || undefined, into) ?? into)
          ? 'renamed'
          : 'moved';
      movedTests.add(path);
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
      if (!file.kinds.includes('move')) file.kinds.push('move');
      if (e.ts >= file.lastChangedAt) {
        file.lastChangedAt = e.ts;
        file.lastChangeSeq = e.seq;
        file.lastCallId = a.callId;
        file.lastChangePlace = write.place;
        file.lastAgentId = e.agentId;
        file.lastHunks = undefined;
        delete file.linesOf;
      }
      file.testLost = {
        kind,
        name: basename(path),
        from: path,
        ...(isFolder
          ? { folder: true, into: resolveFolder(state.cwd || undefined, into) ?? into }
          : {}),
      };
      noteTestLost(state, file);
      movedAtPlace.set(path, Math.max(movedAtPlace.get(path) ?? -1, write.place));
      if (turn && !file.turnIds.includes(turn.id)) file.turnIds.push(turn.id);
      if (turn && !turn.filesTouched.includes(path)) turn.filesTouched.push(path);
      noteLeft(state, file);
      noteEdit(state, file);
      outdateRuns(state, file);
      if (!dropped.has(path)) touched.push({ file, verb: changeVerb('move') });
    }
    for (const write of returningFolders) {
      if ((moveJudged?.did(write) ?? judged?.did(write) ?? 'open') !== 'yes') continue;
      if (write.movedFrom === undefined) continue;
      const path = knownName(state, write.path);
      const movedAt = movedAtPlace.get(path);
      if (movedAt !== undefined && write.place < movedAt) continue;
      const existing = ownEntry(state.files, path);
      const lost = existing?.testLost;
      if (
        !existing ||
        !lost?.folder ||
        lost.kind === 'skipped' ||
        lost.into === undefined ||
        !sameResolved(write.movedFrom, lost.into)
      )
        continue;
      existing.wasThere = true;
      restoreMovedTest(existing, path);
      noteTestLost(state, existing);
      noteLeft(state, existing);
      noteEdit(state, existing);
      outdateRuns(state, existing);
    }
  }
  for (const write of named) {
    if (movedTests.has(knownName(state, write.path))) continue;
    tell(write);
  }

  // Only now it is known what went, in this command too.
  const again = whatMayBeBack(state, a, makes, passed, isGone);
  for (const [file, place] of again.gone) {
    isThere(state, file);
    back.set(file, place);
  }
  for (const [file, { names, place, isLost }] of again.moved) {
    if (isLost)
      maybe.push({ what: ELSEWHERE, path: file.path, place: Math.max(place, 0), goes: true });
    for (const name of names) {
      if (!ownEntry(state.files, knownName(state, name)))
        tell({ path: name, change: 'update', place, did: 'open', again: true });
    }
  }
  // Nobody knows yet what went, so the next record tells of that again, and of what depends on it.
  if (isEarly(e) && writes) {
    const places = new Set(a.openWrites?.map(({ place }) => place));
    a.openWrites = writes.files.filter(
      ({ movedFrom, change, place }) => movedFrom || change === 'delete' || places.has(place),
    );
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
    if (!file.gone) maybe.push({ what: AGAIN, path: file.path, place: inTime(place), goes: true });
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
    const rest = all.filter((one) => !isFate(one)).slice(-MAX_UNREAD);
    const kept = new Set([...rest, ...lastFates(all.filter(isFate))]);
    state.unreadChanges = all.filter((one) => kept.has(one));
    if (open.length > 0) state.counters.unreadChanges = (state.counters.unreadChanges ?? 0) + 1;
  }
  settleThere(state, a, shown);
}

const MAY_HAVE = 'May have changed';

/** No check tells whether a file is still there, so what comes later does not push this note out. */
const isFate = ({ goes, what }: UnreadChange) => goes === true || what === MOVED_FOLDER;

/** Of many such notes the last one of each kind for a file, so that none is without any. */
function lastFates(fates: readonly UnreadChange[]): Iterable<UnreadChange> {
  if (fates.length <= MAX_FATES) return fates;
  const byFile = fates.map((one): [string, UnreadChange] => {
    const { what, path, callId, place } = one;
    return [path === undefined ? `${callId} ${place}` : `${what === AGAIN} ${path}`, one];
  });
  return new Map(byFile).values();
}

interface Judged extends CommandWrite {
  did: DidWrite;
  /** A file of the session had this name before, and it may have it again. */
  again?: true;
}

/** So that the next record of the command, which tells the same, does not take it for proven. */
const inDoubt = (write: Judged): Judged => ({ ...write, did: 'open', doubtful: true });

interface EachFile {
  files: Judged[];
  unread: UnreadWrite[];
}

/** What the parts of a command did to each file, all together: a folder stands for the files in it. */
function fileByFile(
  named: readonly Judged[],
  inFolders: (write: Judged, before: readonly Judged[]) => EachFile,
  isMade: (write: Judged) => boolean,
): EachFile {
  const all: Judged[] = [];
  const unread: UnreadWrite[] = [];
  for (const write of named) {
    // As the steps before have left them.
    const before = all.filter((one) => takesFrom(one) !== '' || isMade(one));
    const each = inFolders(write, before);
    all.push(...each.files);
    unread.push(...each.unread);
  }
  const isWayBack = (one: Judged, other: Judged) =>
    one.movedFrom === other.path && one.path === other.movedFrom && one.place > other.place;
  // What was moved away and back is as it was, unless something changed it there.
  const files = all.flatMap((write): Judged[] => {
    const away = all.find((one) => isWayBack(write, one));
    const pair = away ?? all.find((one) => isWayBack(one, write));
    if (!pair) return [write];
    if (pair.did !== 'yes' || write.did !== 'yes') return [{ ...write, did: 'open' }];
    if (!away) return [];
    const { path, place, movedFrom, did } = write;
    // It may have gone from where it lay in between.
    if (all.some((one) => one !== write && takesFrom(one) === movedFrom && one.did === 'open'))
      return [inDoubt({ path, change: 'delete', place, did })];
    return [{ path, change: 'update', place, did: 'open', again: true }];
  });
  // What was removed is there again when a later step put a file in its place for sure, and it may be
  // when that step only may have.
  const left = files.flatMap((write): Judged[] => {
    const { change, path, place, did } = write;
    const later = files.filter(
      (one) => one.change !== 'delete' && one.path === path && one.place > place,
    );
    if (change !== 'delete' || later.length === 0) return [write];
    return later.some(isMade) ? [] : [{ ...write, did: did === 'yes' ? 'open' : did }];
  });
  return { files: left, unread };
}

/** The files that one step moves, removes or writes, and what of it nobody can tell by name. */
function eachFile(
  state: RunState,
  a: Activity,
  write: Judged,
  before: readonly Judged[],
  changed: CommandChanges | undefined,
  steps: readonly CommandStep[] | undefined,
): EachFile {
  if (write.outOf) {
    const { outOf, path } = write;
    const here = before.filter((one) => one.into === outOf && isWithinFolder(path, one.path));
    const back = [...comeBackFrom(state, a, outOf, path), ...here.map((one) => one.path)];
    if (back.length > 0) return { files: back.map((path) => ({ ...write, path })), unread: [] };
  }
  // With a folder all goes that is in it. Git leaves a file that it does not know.
  const isFile = ownEntry(state.files, knownName(state, write.path)) !== undefined;
  if (write.change === 'delete' && write.named?.endsWith('/') && !isFile) {
    const { there } = filesIn(state, a, write.path, before, write.place);
    const files = there.flatMap((path): Judged[] => {
      const file = ownEntry(state.files, knownName(state, path));
      const goes = !write.staged || (file ? isKnownToGit(state, a, file, write.place) : 'perhaps');
      if (!goes) return [];
      return [goes === true && !write.maybe ? { ...write, path } : inDoubt({ ...write, path })];
    });
    return { files, unread: [] };
  }
  const inside = write.movedFrom ? insideOfFolder(state, a, write, before, changed, steps) : [];
  if (inside.some(({ movedFrom }) => movedFrom)) return { files: inside, unread: [] };
  const goes = write.movedFrom ?? write.path;
  const isPattern = write.pattern && !ownEntry(state.files, knownName(state, goes));
  if (!isPattern && !mayBeFolder(write)) return { files: [write], unread: [] };
  const what = isPattern ? `a command on ${write.named ?? goes}` : MOVED_FOLDER;
  return { files: inside, unread: [{ what, place: write.place }] };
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

/**
 * The files of the session in this folder before a step, and those that went from it. `before`: the
 * writes of the same command that came first.
 */
function filesIn(
  state: RunState,
  a: Activity,
  folder: string,
  before: readonly Judged[],
  place: number,
) {
  const [there, gone] = [new Set<string>(), new Set<string>()];
  for (const file of Object.values(state.files)) {
    if (isMadeBehind(a, file, place)) continue;
    const name = inFull(state, file.path);
    if (name !== folder && isWithinFolder(folder, name)) (file.gone ? gone : there).add(name);
  }
  for (const { path, movedFrom, change, did } of before) {
    const from = takesFrom({ path, movedFrom, change });
    if (did === 'yes' && there.delete(from)) gone.add(from);
    if (change === 'delete' || did === 'missing') continue;
    if (path === folder || !isWithinFolder(folder, path)) continue;
    there.add(path);
    gone.delete(path);
  }
  return { there: [...there], gone: [...gone] };
}

/** The name that a step takes a file from. */
const takesFrom = ({ path, movedFrom, change }: Pick<Judged, 'path' | 'movedFrom' | 'change'>) =>
  movedFrom ?? (change === 'delete' ? path : '');

const outerOf = (path: string) => path.replace(/\/[^/]*$/, '');

/** Whether `mv a.ts tmp` brought this file here, which can have made `tmp` its name. */
function wasNamed(state: RunState, name: string): boolean {
  const file = ownEntry(state.files, knownName(state, name));
  const by = file && ownEntry(state.activities, file.lastCallId);
  return by?.writes?.files.some((one) => one.guess && inFull(state, one.path) === name) === true;
}

/**
 * The moves of single files that the move of a folder stands for, as far as the files are known. When
 * nobody knows where they are now, the files that went.
 */
function insideOfFolder(
  state: RunState,
  a: Activity,
  write: Judged,
  before: readonly Judged[],
  changed: CommandChanges | undefined,
  steps: readonly CommandStep[] | undefined,
): Judged[] {
  const { path, place, did, movedFrom: from = '' } = write;
  // A complaint names what the words do.
  const wentFrom = (name: string): Judged => ({
    path: name,
    change: 'delete',
    place,
    did,
    named: write.named ?? from,
  });
  // A file without an ending is no folder, but whether the other name is one is not known.
  if (ownEntry(state.files, knownName(state, from))) return [inDoubt(wentFrom(from))];
  const [only, ...others] = filesIn(state, a, from, before, place).there;
  if (only && others.length === 0 && looksLikeFile(path) && wasNamed(state, only))
    return [{ ...write, movedFrom: only }];
  const added = (folder: string) =>
    (changed?.files ?? []).flatMap((one) =>
      one.change === 'add' && one.path !== folder && isWithinFolder(folder, one.path)
        ? [pathBelow(folder, one.path)]
        : [],
    );
  // `mv src/old src/new` gives it that name, and moves it into the other folder when there is one. In
  // `mv src/old/ src/new/` the words have the second name already.
  const words = steps?.find((step) => step.place === place)?.words ?? [];
  const names = words.filter((word) => !/^(?:-|git$|mv$|\/dev\/null$)/.test(word));
  const target = names[1] ?? '';
  const isNamed = names.length === 2;
  const isInside = isNamed && target.endsWith('/');
  const named = isInside ? outerOf(path) : path;
  let to: string | undefined = path;
  /** A folder of that name has files already, so it is not said for sure that these went. */
  let isTaken = false;
  if (isNamed && added(path).length === 0) {
    const wasThere = isFolder(state, a, named, place);
    if (isInside && added(named).length > 0) to = named;
    else if (isInside && wasThere === false) to = named;
    else if (isInside) to = wasThere === true || wasThere === 'holds' ? path : undefined;
    else if (wasThere === 'holds' || wasThere === 'perhaps') isTaken = true;
    else if (wasThere) to = `${path}/${basename(from)}`;
  }
  if (to !== undefined && filesIn(state, a, to, before, place).there.length > 0) isTaken = true;
  if (isTaken) to = undefined;
  const places = to === undefined ? [path, named] : [to];
  if (to !== undefined && to !== path && did === 'yes')
    correctWrites(state, a, [[write, { path: to }]]);
  const moved = new Map<string, Judged>();
  for (const old of filesIn(state, a, from, before, place).there) {
    const name = pathBelow(from, old);
    const file = ownEntry(state.files, knownName(state, old));
    // The record before this one has told what a later step puts there.
    if (file?.lastCallId === a.callId && (file.lastChangePlace ?? 0) > place) continue;
    if (to !== undefined) moved.set(name, { ...write, path: `${to}/${name}`, movedFrom: old });
    else {
      // What was made here and went is not told, and this may lie in the other folder.
      const mayBeOut = before.some((one) => takesFrom(one) === old && one.did === 'open');
      const isOpen =
        did === 'yes' &&
        (isTaken || file?.made || mayBeOut || (file && fateOf(state, file) !== undefined));
      const went = wentFrom(old);
      moved.set(name, isOpen || write.doubtful ? inDoubt(went) : went);
    }
  }
  if (to !== undefined)
    for (const name of added(to))
      moved.set(name, { ...write, path: `${to}/${name}`, movedFrom: `${from}/${name}` });
  // What an earlier move took from there with its folder comes back with it, unless it went there.
  const lost = new Set([
    ...filesIn(state, a, from, before, place).gone,
    ...before.filter((one) => one.did === 'yes').map(takesFrom),
  ]);
  for (const old of filesIn(state, a, named, before, place).gone) {
    const took = before.findLast((one) => takesFrom(one) === old);
    const file = ownEntry(state.files, knownName(state, old));
    const call = took ? a : ownEntry(state.activities, file?.lastCallId ?? '');
    const move = tookAway(state, call, old, took ? took.place : file?.lastChangePlace);
    if (!move?.movedFrom) continue;
    const rest = pathBelow(inFull(state, move.movedFrom), old);
    const went = inFull(state, move.path);
    for (const folder of [went, outerOf(went)]) {
      const lay = `${folder}/${rest}`;
      const name = pathBelow(from, lay);
      if (name === lay || !places.some((one) => `${one}/${name}` === old)) continue;
      if (lost.has(lay)) continue;
      const mayBeLost =
        wasMoved(state, a, lay) ||
        before.some((one) => takesFrom(one) === lay && one.did === 'open');
      const isSure = to !== undefined && folder === went && !mayBeLost;
      const back = { ...write, path: old, movedFrom: lay };
      if (!moved.has(name)) moved.set(name, isSure ? back : inDoubt(back));
    }
  }
  return [...moved.values()];
}

/** Keeps what the record says of these kept words, because a later command can ask for it. */
function correctWrites(
  state: RunState,
  a: Activity,
  known: ReadonlyArray<[CommandWrite, Partial<CommandWrite>]>,
): void {
  if (!a.writes || known.length === 0) return;
  readOnceMore(state, a);
  const keyOf = ({ place, path, movedFrom }: CommandWrite) => `${place} ${movedFrom} ${path}`;
  const more = new Map(known.map(([write, one]) => [keyOf(write), one]));
  const files = a.writes.files.map((one) => ({ ...one, ...more.get(keyOf(one)) }));
  a.writes = { ...a.writes, files };
}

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
  goneAgain(state, a);
  takeBack(state, a.callId, ({ path }) => path !== undefined);
  for (const { path, file } of a.filesBefore ?? []) {
    const now = ownEntry(state.files, path);
    if (!now?.inferred || now.lastCallId !== a.callId) continue;
    if (file) {
      setEntry(state.files, path, file);
      noteLeft(state, file);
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

/** Work whose files are Git's and not the agent's. A patch is the agent's, and what `clean` deletes. */
const BY_GIT = /^git (?!rm|restore|apply|clean)/;

const allSteps = (state: RunState, { input, reading }: Activity) =>
  input.kind === 'command' && !reading
    ? stepsOf(input.command, input.cwd || state.cwd || undefined)
    : undefined;

/** The steps that say it when they took no file, with those that name one and are not asked about. */
const PUTS_BACK = /^git (?:checkout|restore)$/;
const NO_SCRIPT =
  /^npm (?:error|ERR!) Missing script|^\s*ERR_PNPM_NO_SCRIPT|^error: Script not found|^error Command ".*" not found/m;
const NO_ARCHIVE =
  /^unzip:\s+cannot find|^(?:bsd|g)?tar: (?:Error opening archive|\S+\.(?:tar|t[a-z0-9]{2,3}|tar\.\w+): .*No such file)/m;
const NO_TARGET =
  /^g?make: (?:\*\*\* (?:No targets specified|No rule to make target [^,\n]*\. )|Nothing to be done)/m;
/** With these it did something. */
const MOVED_ON = /^(?:Updating [0-9a-f]+\.\.|Merge made by |Successfully rebased )/m;
/**
 * What a step prints that did nothing, because it had nothing to do or did not begin, and the steps
 * that print it. Another one beside it may have worked. The last text tells that it had begun.
 */
const DID_NOTHING: ReadonlyArray<[prints: RegExp, step: RegExp, begun?: RegExp]> = [
  [/^Updated 0 paths from /m, /^staged git (?:checkout|restore)$/],
  [/^No local changes to save/m, /^stash /],
  [/^No stash entries found/m, /^pop /],
  [/^Already on '/m, /^other git (?:checkout|switch)$/],
  [
    /^Already up to date|^Current branch .* is up to date/m,
    /^newer git (?:pull|merge|rebase)$/,
    MOVED_ON,
  ],
  [
    /^There is no tracking information for|^(?:error|fatal): (?:cannot pull |unable to access |Could not read from remote|Need to specify how to reconcile)/m,
    /^newer git pull$/,
    MOVED_ON,
  ],
  [/^fatal: Not possible to fast-forward/m, /^newer git (?:pull|merge)$/],
  [/^error: cannot rebase\b/m, /^newer git (?:pull|rebase)$/],
  [/^merge: .* - not something we can merge/m, /^newer git (?:pull|merge)$/],
  // Of several commits the first ones may have come before it stopped.
  [
    /^error: .* would be overwritten by (?:merge|revert|cherry-pick)\b/im,
    /^(?:newer|other|pop) git (?:pull|merge|rebase|cherry-pick|revert|stash)$/,
    /^(?:Rebasing \(|\[\S.* [0-9a-f]{7,40}\] )/m,
  ],
  [
    /^(?:fatal|error): .*\b(?:in progress|to abort)\b/m,
    /^\w+ git (?:merge|rebase|cherry-pick|revert|am)$/,
  ],
  [/^error: can't open patch /m, /^any git apply$/],
  [NO_SCRIPT, /^\w+ (?:npm|pnpm|yarn|bun)$/],
  [NO_ARCHIVE, /^copy (?:unzip|(?:bsd|g)?tar)$/],
  [NO_TARGET, /^\w+ g?make$/],
];
/** So does any program, but the text does not tell of which step it is. */
const DID_NOT_BEGIN =
  /^npm (?:error|ERR!) could not determine executable to run|^\S*python[\d.]*: can't open file |^Error: Cannot find module (?:.*\n)+.*requireStack: \[\]/m;

const changedBy = (e: StoredEvent) =>
  e.kind === 'tool.completed' && e.result.kind === 'command' ? e.result.changed : undefined;

const printedBy = (e: StoredEvent) =>
  e.kind === 'tool.failed'
    ? e.errorExcerpt
    : e.kind === 'tool.completed' && e.result.kind === 'command'
      ? e.result.outputExcerpt
      : '';

/** The steps of a command that can make a file again, in their order. */
function stepsThatMake(
  state: RunState,
  a: Activity,
  e: StoredEvent,
  read: readonly MakesAgain[],
  steps: readonly CommandStep[] | undefined,
): MakesAgain[] {
  const printed = printedBy(e);
  const tests = state.verifications.filter(
    (run) =>
      run.callId === a.callId && run.method === 'test' && !run.caveats.includes('not-started'),
  );
  // A checkout of one file is not among them, and says the same when it found nothing to do.
  const isOnlyOne = steps?.filter(({ program }) => PUTS_BACK.test(program)).length === 1;
  const told = read.map((one) =>
    one.folder && isOnlyOne && TOOK_FILES.test(printed)
      ? { ...one, by: 'staged' as const, within: [one.folder] }
      : one,
  );
  const isAlone = steps?.filter(({ program }) => !/^(?:|=|cd)$/.test(program)).length === 1;
  const isIdle = (one: MakesAgain) =>
    (isAlone && DID_NOT_BEGIN.test(printed)) ||
    DID_NOTHING.some(([prints, step, begun]) => {
      const isIts = ({ by, tool }: MakesAgain) => step.test(`${by} ${tool}`);
      return (
        isIts(one) &&
        prints.test(printed) &&
        !begun?.test(printed) &&
        told.filter(isIts).length === 1 &&
        (one.by !== 'staged' || isOnlyOne)
      );
    });
  // A list of the changed files has such a file, unless Git brought it.
  // The record before this one can have brought it.
  const list = changedBy(e) ?? (a.result?.kind === 'command' ? a.result.changed : undefined);
  const listsAll = list?.complete ?? tellsItsChanges(state, a, state.listsChanges === true);
  return [
    ...told.filter((one) => !isIdle(one)),
    ...tests.map(({ place = 0 }) => ({ by: 'tests' as const, place })),
  ]
    .filter(({ by }) => !listsAll || !/^(?:any|build|tool|tests)$/.test(by))
    .sort((one, other) => one.place - other.place);
}

/** Whether the session knows a file of this name or had one, or knows one in a folder that goes. */
const isOfSession = (state: RunState, a: Activity, { path, change, place }: CommandWrite) =>
  ownEntry(state.files, knownName(state, path)) !== undefined ||
  (change === 'delete'
    ? filesIn(state, a, path, [], place).there.length > 0
    : wasMoved(state, a, path));

/**
 * Takes a move back that a later one may have undone: the file is told under its old name again. It
 * says whether it did.
 */
function movesBack(
  state: RunState,
  a: Activity,
  e: StoredEvent,
  from: string,
  to: string,
  place: number,
): boolean {
  const file = ownEntry(state.files, from);
  if (!file?.kinds.includes('move') || ownEntry(state.files, to)) return false;
  const names = namesBefore(state, a, from, place);
  if (!names.includes(inFull(state, to))) return false;
  renameFile(state, from, to, e.ts);
  if (names.at(-1) === inFull(state, to)) dropKind(file, 'move');
  return true;
}

/** A copy that stays as it is when the file changes, with one more behind it. */
function asItIs({ before, ...file }: FileState): FileState {
  const { before: _, ...earlier } = before ?? {};
  return {
    ...file,
    kinds: [...file.kinds],
    turnIds: [...file.turnIds],
    ...(before ? { before: earlier as FileState } : {}),
  };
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
    const before = !write && known && asItIs(known);
    applyFileChange(state, a, change, e, alone ? log : quiet, turn, { place, printed });
    if (before && known.lastCallId === a.callId) known.before = before;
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
