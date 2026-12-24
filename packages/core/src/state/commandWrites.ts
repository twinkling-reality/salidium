import type { StoredEvent } from '@salidium/protocol';
import { isWithinFolder, pathBelow } from '../verification/folders.ts';
import { beganAfter } from '../verification/judgeRuns.ts';
import { basename, type ChangeLog } from './changeLog.ts';
import { changeVerb, markRemovedUnknown, renameFile } from './fileChanges.ts';
import { ownEntry, setEntry } from './keyedRecord.ts';
import type { Activity, FileState, RunState, Turn, UnreadChange } from './runState.ts';

const MAX_UNREAD = 50;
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
 * Takes over the files a finished command changed, as its words say. A command that failed or was
 * stopped counts too, because it may have written before; one that was refused never comes here.
 */
export function applyCommandWrites(
  state: RunState,
  a: Activity,
  e: StoredEvent,
  log: ChangeLog,
  turn: Turn | undefined,
): void {
  if (!a.writes) return;
  // What waits for a check that failed did not run.
  const failed = state.verifications
    .filter((run) => run.callId === a.callId && run.outcome === 'fail' && !run.others)
    .filter((run) => !run.caveats.includes('exit-masked'))
    .flatMap((run) => (run.place === undefined ? [] : [run.place]));
  const ran = ({ place, needs }: { place: number; needs?: number }) =>
    needs === undefined || !failed.some((at) => at >= needs && at < place);

  const touched: Array<{ file: FileState; verb: string }> = [];
  for (const write of a.writes.files) {
    if (!ran(write)) continue;
    const from = write.movedFrom && knownName(state, write.movedFrom);
    const path = knownName(state, write.path);
    if (from && from !== path) renameFile(state, from, path);
    const existing = ownEntry(state.files, path);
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
    if (!file.kinds.includes(write.change)) file.kinds.push(write.change);
    if (e.ts >= file.lastChangedAt) {
      file.lastChangedAt = e.ts;
      file.lastChangeSeq = e.seq;
      file.lastCallId = a.callId;
      file.lastChangePlace = write.place;
      file.lastAgentId = e.agentId;
      file.lastHunks = undefined;
    } else if (e.ts < file.firstChangedAt) file.firstChangedAt = e.ts;
    if (turn && !file.turnIds.includes(turn.id)) file.turnIds.push(turn.id);
    if (turn && !turn.filesTouched.includes(path)) turn.filesTouched.push(path);
    for (const v of state.verifications) if (!v.stale && !beganAfter(v, file)) v.stale = true;
    touched.push({ file, verb: changeVerb(write.change) });
  }
  if (touched.length > TOLD_ALONE)
    log.add('what', `Changed ${touched.length} files with a command`, 'inferred', {
      paths: touched.map(({ file }) => file.path),
    });
  else
    for (const { file, verb } of touched)
      log.add('what', `${verb} ${basename(file.path)} with a command`, 'inferred', {
        path: file.path,
        agentId: e.agentId,
      });

  const unread = a.writes.unread.filter(ran).map(
    ({ what, place }): UnreadChange => ({
      what,
      at: e.ts,
      seq: e.seq,
      callId: a.callId,
      place,
    }),
  );
  if (unread.length > 0) {
    state.unreadChanges = [...(state.unreadChanges ?? []), ...unread].slice(-MAX_UNREAD);
    state.counters.unreadChanges = (state.counters.unreadChanges ?? 0) + 1;
  }
}
