import type { CommandChanges, FileChange, StoredEvent } from '@salidium/protocol';
import type { CommandWrite, UnreadWrite } from '../shell/commandWrites.ts';
import {
  checkOutputs,
  lastWorkingStep,
  plannedChecks,
  worksBesideGit,
} from '../verification/classifyCommand.ts';
import { isWithinFolder, pathBelow, resolveFolder } from '../verification/folders.ts';
import { basename, ChangeLog } from './changeLog.ts';
import { forgetEdits, hasRecordedFile, missedAnEdit, noteEdit, outdateRuns } from './editOrder.ts';
import {
  applyFileChange,
  changeVerb,
  markRemovedUnknown,
  noteFate,
  renameFile,
} from './fileChanges.ts';
import { ownEntry, setEntry } from './keyedRecord.ts';
import type { Activity, FileState, RunState, Turn, UnreadChange } from './runState.ts';
import { judgeTurnsAgain } from './settledTurns.ts';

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
  judgeTurnsAgain(state);
  forgetEdits(state);
  // A run that only missed the work of the other session is not outdated.
  for (const run of state.verifications)
    if (run.stale && !missedAnEdit(state, run)) run.stale = false;
}

const withoutPrivate = (path: string) => path.replace(/^\/private(?=\/)/, '');

/**
 * Takes over the files a finished command changed. What the agent's own tool recorded comes first,
 * then what the words of the command say, which also reach files that Git does not see. A command
 * that failed or was stopped counts too, because it may have written before; one that was refused
 * never comes here.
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
  if (!a.writes && !changed) return;
  judgeTurnsAgain(state);
  // What waits for a check that failed did not run.
  const failed = state.verifications
    .filter((run) => run.callId === a.callId && !run.others)
    .filter((run) => run.outcome === 'fail' || run.caveats.includes('not-started'))
    .filter((run) => !run.caveats.includes('exit-masked'))
    .flatMap((run) => (run.place === undefined ? [] : [run.place]));
  const ran = ({ place, needs }: { place: number; needs?: number }) =>
    needs === undefined || !failed.some((at) => at >= needs && at < place);
  let named = (a.writes?.files ?? []).filter(ran);
  let open = (a.writes?.unread ?? []).filter(ran);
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
    const left = applyRecorded(state, a, e, log, turn, changed, named, open);
    const recorded = new Set(changed.files.map(({ path }) => withoutPrivate(path)));
    const root = (a.input.kind === 'command' && a.input.cwd) || state.cwd;
    named = named.filter(({ path }) => {
      if (recorded.has(withoutPrivate(path))) return false;
      // The record holds every change here: this one wrote nothing new, or was put back.
      return !(changed.complete && root && isWithinFolder(root, path));
    });
    if (changed.complete) open = open.filter(({ what }) => BY_GIT.test(what));
    const more = (changed.more ?? 0) + left;
    if (more > 0)
      open.push({
        what: `a command that changed ${more} more file${more === 1 ? '' : 's'}`,
        place: a.lastStep ?? 0,
      });
  }

  const isOutput = outputsOf(state, a);
  const maybe: Array<{ what: string; path: string; place: number }> = [];
  const touched: Array<{ file: FileState; verb: string }> = [];
  for (const write of named) {
    const from = write.movedFrom && knownName(state, write.movedFrom);
    const path = knownName(state, write.path);
    // A branch not taken, `mv -n` or a command that failed may have moved nothing.
    const moved = !write.maybe && e.kind === 'tool.completed';
    if (from && from !== path) {
      if (moved) renameFile(state, from, path);
      else if (ownEntry(state.files, from))
        maybe.push({ what: 'a command', path: from, place: write.place });
    }
    const existing = ownEntry(state.files, path);
    const removed = write.change === 'delete' && !write.maybe && e.kind === 'tool.completed';
    if (existing?.made && removed) {
      existing.gone = true;
      forgetEdits(state);
      continue;
    }
    if (existing && !existing.inferred) {
      // Words may be wrong: a branch not taken, a pattern that matched nothing. The record stands.
      maybe.push({ what: 'a command', path, place: write.place });
      continue;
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
      if (write.whole) file.made = true;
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
      noteFate(file, removed ? 'delete' : 'update', isOutput(write.path));
      file.lastHunks = undefined;
    } else if (e.ts < file.firstChangedAt) file.firstChangedAt = e.ts;
    if (turn && !file.turnIds.includes(turn.id)) file.turnIds.push(turn.id);
    if (turn && !turn.filesTouched.includes(path)) turn.filesTouched.push(path);
    noteEdit(state, file);
    // Beside a recorded file, what only words name takes nothing away.
    if (!hasRecordedFile(state)) outdateRuns(state, file);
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

  // What a check writes itself, as a build does, is there when it ends, so its result holds for it.
  const command = a.input.kind === 'command' ? a.input.command : '';
  const checks = open.length > 0 ? checksOf(state, a) : [];
  const inTime = (at: number) => {
    const check = checks.findLast(({ place }) => place <= at);
    return check && !/[;&|\n]/.test(command.slice(check.place, at)) ? check.place - 1 : at;
  };
  const unread = [...open, ...maybe].map(
    (one): UnreadChange => ({
      what: one.what,
      ...('path' in one ? { path: one.path } : {}),
      ...('guess' in one ? { guess: true as const } : {}),
      at: e.ts,
      seq: e.seq,
      callId: a.callId,
      place: 'path' in one ? one.place : inTime(one.place),
    }),
  );
  if (unread.length > 0) {
    state.unreadChanges = [...(state.unreadChanges ?? []), ...unread].slice(-MAX_UNREAD);
    if (open.length > 0) state.counters.unreadChanges = (state.counters.unreadChanges ?? 0) + 1;
  }
}

/**
 * With the first list it is known that this tool gives one. The commands of the same turn before it
 * had none, so what was guessed of them did not happen, as it is for those that come later.
 */
function takeBackGuesses(state: RunState, a: Activity): void {
  const all = state.unreadChanges ?? [];
  const calls = new Set(all.flatMap(({ callId, guess }) => (guess ? [callId] : [])));
  let kept = all;
  for (const callId of calls) {
    const before = ownEntry(state.activities, callId);
    const open = all.filter((one) => one.callId === callId && one.path === undefined);
    if (before?.status !== 'completed' || before.agentId || !a.turnId || callId === a.callId)
      continue;
    if (before.turnId !== a.turnId || goesOnElsewhere(state, before)) continue;
    if (open.some(({ what }) => BY_GIT.test(what))) continue;
    kept = kept.filter((one) => one.callId !== callId || !one.guess);
    if (open.every(({ guess }) => guess))
      state.counters.unreadChanges = Math.max(0, (state.counters.unreadChanges ?? 0) - 1);
  }
  if (kept !== all) state.unreadChanges = kept;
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
    ? (a.checks ?? plannedChecks(a.input.command, a.input.cwd || state.cwd))
    : [];

/** The place of the last step of a command that may have written a file its words do not name. */
export function lastStepOf(state: RunState, a: Activity): number | undefined {
  if (a.lastStep !== undefined || a.input.kind !== 'command') return a.lastStep;
  return lastWorkingStep(a.input.command, checksOf(state, a), a.writes);
}

const SNAPSHOT = /\.snap$|(?:^|\/)(?:__(?:image_)?snapshots__|[^/]+-snapshots)\//;

/** Tells the files into which a check of this command printed or reported. */
function outputsOf(state: RunState, a: Activity): (path: string) => boolean {
  if (a.input.kind !== 'command' || !MAY_PRINT.test(a.input.command)) return () => false;
  const outputs = checkOutputs(a.input.command, checksOf(state, a));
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

/** Work whose files are Git's and not the agent's. A patch is the agent's. */
const BY_GIT = /^git (?!rm|restore|apply)/;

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
    byGit && command !== undefined && worksBesideGit(command.command, checksOf(state, a));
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
    if (write?.movedFrom) change.movedFrom = knownName(state, write.movedFrom);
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
