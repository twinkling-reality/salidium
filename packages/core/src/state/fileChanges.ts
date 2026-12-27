import type { FileChange, FileChangeKind, StoredEvent, StoredEventOf } from '@salidium/protocol';
import { isWithinFolder, pathBelow } from '../verification/folders.ts';
import { recheckOtherSpans } from './aside.ts';
import { basename, type ChangeLog, clip } from './changeLog.ts';
import { forgetEdits, judgeRunsAgain, noteEdit, outdateRuns } from './editOrder.ts';
import { groupOf, isTestInside } from './fileGroups.ts';
import { ownEntry, setEntry } from './keyedRecord.ts';
import type { Activity, FileState, RunState, Turn } from './runState.ts';
import { judgeTurnsAgain } from './settledTurns.ts';

/** The name the session already has for a path: whole, or seen from the session's folder. */
export function knownName(state: RunState, path: string): string {
  if (ownEntry(state.files, path)) return path;
  const others = [path.startsWith('/private/') ? path.slice('/private'.length) : `/private${path}`];
  if (state.cwd && isWithinFolder(state.cwd, path)) others.push(pathBelow(state.cwd, path));
  return others.find((other) => ownEntry(state.files, other)) ?? path;
}

/**
 * Sticky: once any change replaced a file without saying what it held, its removed count and the
 * session's are lower bounds, whatever exact changes follow.
 */
export function markRemovedUnknown(state: RunState, file: FileState): void {
  file.linesRemovedUnknown = true;
  state.counters.linesRemovedUnknown = true;
}

export function changeVerb(kind: FileChange['change']): string {
  return kind === 'add'
    ? 'Created'
    : kind === 'delete'
      ? 'Deleted'
      : kind === 'move'
        ? 'Moved'
        : 'Changed';
}

/**
 * The event log keeps full excerpts; the in-memory/checkpointed state keeps only what the
 * projections need. Everything else is one drill-through away via the activity's event ids.
 */
export function trimResultForState(
  result: StoredEventOf<'tool.completed'>['result'],
): StoredEventOf<'tool.completed'>['result'] {
  switch (result.kind) {
    case 'command':
      return {
        ...result,
        outputExcerpt: clip(result.outputExcerpt, 240),
        ...(result.changed
          ? {
              changed: {
                ...result.changed,
                files: result.changed.files.map((c) => ({ ...c, hunks: undefined })),
              },
            }
          : {}),
      };
    case 'fileChanges':
      return { ...result, changes: result.changes.map((c) => ({ ...c, hunks: undefined })) };
    case 'subagent':
      return {
        ...result,
        summaryExcerpt: result.summaryExcerpt ? clip(result.summaryExcerpt, 400) : undefined,
      };
    case 'generic':
      return { ...result, excerpt: result.excerpt ? clip(result.excerpt, 240) : undefined };
    default:
      return result;
  }
}

export function inferKindFromResult(e: StoredEventOf<'tool.completed'>): Activity['kind'] {
  switch (e.result.kind) {
    case 'command':
      return 'command';
    case 'fileChanges':
      return 'fileEdit';
    case 'fileRead':
      return 'fileRead';
    case 'subagent':
      return 'subagent';
    default:
      return 'other';
  }
}

/**
 * The same file under a new name since `at`: its history goes along, and the old name is gone. A file
 * that was there under the new name keeps its own history, and what it holds now is as new as the
 * file that took its place.
 */
export function renameFile(state: RunState, old: string, path: string, at: string): void {
  const from = ownEntry(state.files, old);
  if (!from) return;
  const later = ownEntry(state.files, path);
  if (later && later.firstChangedAt > at) goOnAs(state, from, later);
  judgeTurnsAgain(state);
  delete state.files[old];
  for (const t of state.turns)
    if (t.filesTouched.includes(old))
      t.filesTouched = [...new Set(t.filesTouched.map((name) => (name === old ? path : name)))];
  const there = ownEntry(state.files, path);
  if (there) {
    state.counters.filesChanged -= 1;
    forgetEdits(state);
    if (isEarlier(there, from)) {
      const { lastChangedAt, lastChangeSeq, lastCallId, lastChangePlace, lastAgentId } = from;
      keepLinesOf(there, lastCallId);
      Object.assign(there, { lastChangedAt, lastChangeSeq, lastCallId, lastAgentId });
      noteFate(there, 'update');
      if (lastChangePlace === undefined) delete there.lastChangePlace;
      else there.lastChangePlace = lastChangePlace;
      outdateRuns(state, there);
    }
  } else {
    const group = groupOf(state, from);
    for (let one: FileState | undefined = from; one; one = one.before) one.path = path;
    setEntry(state.files, path, from);
    // A document that becomes code has to be checked, and the runs before did not.
    if (groupOf(state, from) !== group) {
      forgetEdits(state);
      outdateRuns(state, from);
    }
  }
}

/** Notes whose lines a file keeps, before a call that may tell none becomes its last one. */
export function keepLinesOf(file: FileState, callId: string): void {
  if (file.lastHunks && file.lastCallId !== callId) file.linesOf ??= file.lastCallId;
}

const dirnameOf = (path: string) => {
  const i = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  return i >= 0 ? path.slice(0, i) : '';
};

const SKIP_COMMENT = /^\s*(?:\/\/|#|\/\*|\*)/;
const SKIP_CALL =
  /(?<!['"`])\b(?:(?:it|test|describe)\.skip|xit|xdescribe|xtest)\s*\(|(?<!['"`])@pytest\.mark\.skip\b|(?<!['"`])\bt\.Skip(?:f|Now)?\s*\(/g;

function skippedDelta(hunks: FileChange['hunks']): number {
  if (!hunks) return 0;
  let delta = 0;
  for (const hunk of hunks)
    for (const line of hunk.lines) {
      const sign = line[0];
      if (sign !== '+' && sign !== '-') continue;
      const text = line.slice(1);
      if (SKIP_COMMENT.test(text)) continue;
      const count = text.match(SKIP_CALL)?.length ?? 0;
      if (count > 0) delta += sign === '+' ? count : -count;
    }
  return delta;
}

/** Updates `file.testLost` when a move takes a test file out of the tests, or brings it back. */
export function noteMovedTest(
  state: RunState,
  file: FileState,
  from: string,
  to: string,
  wasMade: boolean,
): void {
  if (isTestInside(state.cwd, from) && !isTestInside(state.cwd, to) && !wasMade) {
    const kind = dirnameOf(from) === dirnameOf(to) ? 'renamed' : 'moved';
    file.testLost = { kind, name: basename(from) };
  } else if (isTestInside(state.cwd, to) && file.testLost && file.testLost.kind !== 'skipped') {
    delete file.testLost;
  }
}

/** Updates `file.testLost` when a recorded edit adds or removes a skipped test marker. */
export function noteSkippedTests(state: RunState, file: FileState, change: FileChange): void {
  if (change.change === 'delete' || !change.hunks || !isTestInside(state.cwd, file.path)) return;
  const delta = skippedDelta(change.hunks);
  if (delta === 0) return;
  const current = file.testLost?.kind === 'skipped' ? (file.testLost.count ?? 1) : 0;
  const next = current + delta;
  if (next > 0) {
    file.testLost = { kind: 'skipped', name: basename(file.path), count: next };
  } else if (file.testLost?.kind === 'skipped') {
    delete file.testLost;
  }
}

export function dropKind(file: FileState, dropped: FileChangeKind): void {
  const kinds = file.kinds.filter((kind) => kind !== dropped);
  file.kinds = kinds.length > 0 ? kinds : ['update'];
}

/** What the newest change left: nothing, the output of a check, or a file. */
export function noteFate(file: FileState, change: FileChangeKind, printed = false): void {
  if (change === 'delete') file.gone = true;
  else if (file.gone) {
    delete file.gone;
    dropKind(file, 'delete');
    // It was there before, so it is no new one.
    if (!file.made && !file.kinds.includes('update')) file.kinds.unshift('update');
  }
  if (printed) file.printed = true;
  else delete file.printed;
  delete file.shared;
}

/**
 * The files of a session that went or were moved, so that a command that can bring one back need not
 * look at every file. Of a state that was read back from a checkpoint all files are looked at once.
 */
const left = new WeakMap<RunState, FileState[]>();
export const hasLeft = ({ gone, kinds }: FileState) => gone === true || kinds.includes('move');

/** Has to be told of each file that a change left as gone or under another name. */
export function noteLeft(state: RunState, file: FileState): void {
  if (hasLeft(file)) left.get(state)?.push(file);
}

/** One can stand here twice, and one can be there again. New ones come at the end. */
export function filesThatLeft(state: RunState): readonly FileState[] {
  const files = left.get(state) ?? Object.values(state.files).filter(hasLeft);
  left.set(state, files);
  return files;
}

/** A change of which only the file is known, as a hook can tell it. */
export const isNameOnly = (change: FileChange): boolean =>
  change.change === 'update' &&
  change.linesAdded + change.linesRemoved === 0 &&
  !change.hunks &&
  !change.linesUnknown;

/**
 * Says what was done with a file that was counted when only its name was known. A moved file was
 * named as it was called before.
 */
export function tellChange(
  state: RunState,
  a: Activity,
  named: FileChange,
  change: FileChange,
  turn: Turn | undefined,
): void {
  const { path } = change;
  // Its end is still the one that the first report gave it.
  const toldAt = a.endedAt ?? '';
  if (named.path !== path) {
    const from = ownEntry(state.files, named.path);
    const there = ownEntry(state.files, path);
    if (there && (!from || there.firstChangedAt <= toldAt)) {
      // The file whose place it took has a count of its own.
      countChange(there, turn);
      there.meant = true;
      delete there.inferred;
    }
    renameFile(state, named.path, path, toldAt);
  }
  const file = ownEntry(state.files, path);
  if (!file) return;
  if (file.changeCount === 1) file.kinds = [];
  if (!file.kinds.includes(change.change)) file.kinds.push(change.change);
  if (file.lastCallId === a.callId) noteFate(file, change.change);
  noteLeft(state, file);
  if (change.change === 'add' && file.firstChangedAt === toldAt) {
    const group = groupOf(state, file);
    file.made = true;
    delete file.wasThere;
    // A new file in the temporary folder outdates no check.
    if (groupOf(state, file) === group) return;
    forgetEdits(state);
    judgeRunsAgain(state);
  }
}

/** A later call named the file by its new name already, and what it did belongs to its history. */
function goOnAs(state: RunState, file: FileState, later: FileState): void {
  const { path, made, wasThere, inferred, firstChangedAt } = file;
  Object.assign(file, later, {
    ...{ path, made, wasThere, inferred, firstChangedAt },
    changeCount: file.changeCount + later.changeCount,
    linesAdded: file.linesAdded + later.linesAdded,
    linesRemoved: file.linesRemoved + later.linesRemoved,
    kinds: [...new Set([...file.kinds, ...later.kinds])],
    turnIds: [...new Set([...file.turnIds, ...later.turnIds])],
  });
  delete state.files[later.path];
  state.counters.filesChanged -= 1;
  noteLeft(state, file);
  forgetEdits(state);
}

function countChange(file: FileState, turn: Turn | undefined): void {
  file.changeCount += 1;
  if (turn && !file.turnIds.includes(turn.id)) file.turnIds.push(turn.id);
}

export function logChange(log: ChangeLog, change: FileChange, agentId: string | undefined): void {
  const delta =
    change.change === 'delete' || change.linesUnknown
      ? ''
      : ` (+${change.linesAdded} −${change.linesRemoved})`;
  log.add('what', `${changeVerb(change.change)} ${basename(change.path)}${delta}`, 'observed', {
    path: change.path,
    change: change.change,
    linesAdded: change.linesAdded,
    linesRemoved: change.linesRemoved,
    agentId,
  });
}

const isEarlier = (a: FileState, b: FileState) =>
  a.lastChangedAt === b.lastChangedAt
    ? a.lastChangeSeq < b.lastChangeSeq
    : a.lastChangedAt < b.lastChangedAt;

export function applyFileChange(
  state: RunState,
  a: Activity,
  change: FileChange,
  e: StoredEvent,
  log: ChangeLog,
  turn: Turn | undefined,
  /** For a change that a command made: where in it the change stands, and whether a check wrote it. */
  {
    place,
    printed,
    byTool,
  }: { place?: number | undefined; printed?: boolean; byTool?: boolean } = {},
) {
  if (!change.applied) {
    state.issues.push({
      id: `patch:${e.id}:${change.path}`,
      kind: 'patchFailed',
      summary: `Patch not applied: ${basename(change.path)}`,
      seq: e.seq,
      ts: e.ts,
      callId: a.callId,
    });
    log.add('review', `Patch not applied: ${basename(change.path)}`, 'observed');
    return;
  }
  judgeTurnsAgain(state);
  const wasMade =
    change.movedFrom !== undefined &&
    change.movedFrom !== change.path &&
    ownEntry(state.files, change.movedFrom)?.made === true;
  if (change.movedFrom && change.movedFrom !== change.path)
    renameFile(state, change.movedFrom, change.path, e.ts);
  const existing = ownEntry(state.files, change.path);
  const file: FileState = existing ?? {
    path: change.path,
    changeCount: 0,
    linesAdded: 0,
    linesRemoved: 0,
    kinds: [],
    firstChangedAt: e.ts,
    lastChangedAt: e.ts,
    lastChangeSeq: e.seq,
    lastCallId: a.callId,
    turnIds: [],
  };
  if (!existing) {
    if (change.change === 'add' && !change.movedFrom) file.made = true;
    else if (byTool) file.wasThere = true;
    setEntry(state.files, change.path, file);
    state.counters.filesChanged += 1;
  }
  delete file.before;
  countChange(file, turn);
  file.linesAdded += change.linesAdded;
  file.linesRemoved += change.linesRemoved;
  if (!file.kinds.includes(change.change)) file.kinds.push(change.change);
  // The record of a helper is read after that of the session, and can tell how the file began.
  if (e.ts < file.firstChangedAt) {
    file.firstChangedAt = e.ts;
    if (change.change === 'add' && !change.movedFrom) file.made = true;
    else delete file.made;
  }
  // An older edit that is read late adds its lines, but the newest edit stays the last one. What
  // only words said of the file gives way to the record, but for its end: no record tells that.
  const isGone = file.inferred && file.gone && e.ts < file.lastChangedAt;
  if (!isGone && (e.ts >= file.lastChangedAt || file.inferred)) {
    keepLinesOf(file, a.callId);
    file.lastChangedAt = e.ts;
    file.lastChangeSeq = e.seq;
    file.lastCallId = a.callId;
    file.lastAgentId = e.agentId;
    if (place === undefined) delete file.lastChangePlace;
    else file.lastChangePlace = place;
    noteFate(file, change.change, printed);
    if (change.hunks) {
      file.lastHunks = change.hunks.slice(0, 20);
      delete file.linesOf;
    }
  }
  if (change.movedFrom && change.movedFrom !== change.path)
    noteMovedTest(state, file, change.movedFrom, change.path, wasMade);
  noteSkippedTests(state, file, change);
  delete file.inferred;
  if (byTool) file.meant = true;
  if (change.userModifiedBefore) file.userModifiedBefore = true;
  if (change.linesUnknown) {
    file.linesUnknown = true;
    state.counters.linesUnknown = true;
  }
  if (change.linesRemovedUnknown || change.linesUnknown) markRemovedUnknown(state, file);
  if (turn && !turn.filesTouched.includes(change.path)) turn.filesTouched.push(change.path);
  state.counters.linesAdded += change.linesAdded;
  state.counters.linesRemoved += change.linesRemoved;
  noteLeft(state, file);
  noteEdit(state, file);
  outdateRuns(state, file);
  recheckOtherSpans(state, e.seq, log, e.ts);

  if (!isNameOnly(change)) logChange(log, change, e.agentId);
  if (change.userModifiedBefore)
    log.add(
      'review',
      `You changed this edit before you allowed it: ${basename(change.path)}`,
      'observed',
      { path: change.path, rule: 'user-modified' },
    );
}
