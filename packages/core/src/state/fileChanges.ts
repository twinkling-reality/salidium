import type { FileChange, FileChangeKind, StoredEvent, StoredEventOf } from '@salidium/protocol';
import { basename, type ChangeLog, clip } from './changeLog.ts';
import { forgetEdits, noteEdit, outdateRuns } from './editOrder.ts';
import { groupOf } from './fileGroups.ts';
import { ownEntry, setEntry } from './keyedRecord.ts';
import type { Activity, FileState, RunState, Turn } from './runState.ts';
import { judgeTurnsAgain } from './settledTurns.ts';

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
 * The same file under a new name: its history goes along, and the old name is gone. A file that was
 * there under the new name keeps its own history, and what it holds now is as new as the file that
 * took its place.
 */
export function renameFile(state: RunState, old: string, path: string): void {
  const from = ownEntry(state.files, old);
  if (!from) return;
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
      Object.assign(there, { lastChangedAt, lastChangeSeq, lastCallId, lastAgentId });
      noteFate(there, 'update');
      if (lastChangePlace === undefined) delete there.lastChangePlace;
      else there.lastChangePlace = lastChangePlace;
      outdateRuns(state, there);
    }
  } else {
    const group = groupOf(state, from);
    from.path = path;
    setEntry(state.files, path, from);
    // A document that becomes code has to be checked, and the runs before did not.
    if (groupOf(state, from) !== group) {
      forgetEdits(state);
      outdateRuns(state, from);
    }
  }
}

/** What the newest change left: nothing, the output of a check, or a file. */
export function noteFate(file: FileState, change: FileChangeKind, printed = false): void {
  if (change === 'delete') file.gone = true;
  else delete file.gone;
  if (printed) file.printed = true;
  else delete file.printed;
  delete file.shared;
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
  if (change.movedFrom && change.movedFrom !== change.path)
    renameFile(state, change.movedFrom, change.path);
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
  file.changeCount += 1;
  file.linesAdded += change.linesAdded;
  file.linesRemoved += change.linesRemoved;
  if (!file.kinds.includes(change.change)) file.kinds.push(change.change);
  // An older edit that is read late adds its lines, but the newest edit stays the last one. What
  // only words said of the file gives way to the record.
  if (e.ts >= file.lastChangedAt || file.inferred) {
    file.lastChangedAt = e.ts;
    file.lastChangeSeq = e.seq;
    file.lastCallId = a.callId;
    file.lastAgentId = e.agentId;
    if (place === undefined) delete file.lastChangePlace;
    else file.lastChangePlace = place;
    noteFate(file, change.change, printed);
    if (change.hunks) file.lastHunks = change.hunks.slice(0, 20);
  } else if (e.ts < file.firstChangedAt) file.firstChangedAt = e.ts;
  delete file.inferred;
  if (byTool) file.meant = true;
  if (change.userModifiedBefore) file.userModifiedBefore = true;
  if (change.linesUnknown) {
    file.linesUnknown = true;
    state.counters.linesUnknown = true;
  }
  if (change.linesRemovedUnknown || change.linesUnknown) markRemovedUnknown(state, file);
  if (turn && !file.turnIds.includes(turn.id)) file.turnIds.push(turn.id);
  if (turn && !turn.filesTouched.includes(change.path)) turn.filesTouched.push(change.path);
  state.counters.linesAdded += change.linesAdded;
  state.counters.linesRemoved += change.linesRemoved;
  noteEdit(state, file);
  outdateRuns(state, file);

  const verb = changeVerb(change.change);
  const delta =
    change.change === 'delete' || change.linesUnknown
      ? ''
      : ` (+${change.linesAdded} −${change.linesRemoved})`;
  const placeholder =
    change.change === 'update' &&
    change.linesAdded + change.linesRemoved === 0 &&
    !change.hunks &&
    !change.linesUnknown;
  if (!placeholder) {
    log.add('what', `${verb} ${basename(change.path)}${delta}`, 'observed', {
      path: change.path,
      change: change.change,
      linesAdded: change.linesAdded,
      linesRemoved: change.linesRemoved,
      agentId: e.agentId,
    });
  }
  if (change.userModifiedBefore)
    log.add(
      'review',
      `You had edited ${basename(change.path)} before the agent changed it`,
      'observed',
      { path: change.path, rule: 'user-modified' },
    );
}
