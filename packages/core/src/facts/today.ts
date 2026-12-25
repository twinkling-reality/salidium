import type {
  After,
  ChangedFile,
  Facts,
  FileSum,
  OtherChange,
  Run,
  ShortRun,
  Why,
  Wrote,
} from '@salidium/protocol';
import { isSensitivePath } from '../redaction/sensitivePaths.ts';
import { groupOf } from '../state/fileGroups.ts';
import type { FileState, RunState, Verification } from '../state/runState.ts';
import { plannedChecks } from '../verification/classifyCommand.ts';
import { beganAfter, closes, compareRuns } from '../verification/judgeRuns.ts';
import { judgeSession } from '../verification/judgeSession.ts';

// What the judges of today say, in the shape of the page. This file goes when they do. It decides
// nothing about a command itself: where today's judges do not know something, it stays unsaid.

/** What only the daemon knows about a session. */
export interface Around {
  /** Times in which the person had paused Salidium. */
  pauses?: Facts['pauses'];
  /** Files that other sessions changed in the same folder. */
  others?: OtherChange[];
}

/** So many entries of a list are in a page. The rest is counted. */
export const MOST = 50;
const RUNS = 40;

/** The first entries of a list, and how many were left out. */
export const most = <T>(list: readonly T[], n = MOST) => ({
  list: list.slice(0, n),
  left: Math.max(0, list.length - n),
});
/** The numbers of what was left out, without the lists that are whole. */
export function lessOf<List extends string>(left: Record<List, number>) {
  const some = Object.entries<number>(left).filter(([, n]) => n > 0);
  return some.length ? { less: Object.fromEntries(some) as Partial<Record<List, number>> } : {};
}

export const pathIn = ({ cwd }: Pick<RunState, 'cwd'>, path: string): string =>
  cwd && path.startsWith(`${cwd}/`) ? path.slice(cwd.length + 1) : path;
const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);
/** The recorder keeps the beginning of a long command and puts this sign behind it. */
const isCut = (command: string) => command.endsWith('…');

const WHY: Array<[caveat: string, why: Why]> = [
  ['still-running', 'open'],
  ['background', 'open'],
  ['no-tests-ran', 'empty'],
  ['not-started', 'absent'],
  ['program-absent', 'missing'],
  ['timed-out', 'timeout'],
  ['interrupted', 'broken'],
  ['not-finished', 'broken'],
];

/** A run as the page shows it, with the record from which it was made. */
export interface Checked {
  is: Verification;
  run: Omit<Run, 'after' | 'late'>;
}

function checkedBy(state: RunState) {
  const of = new Map<string, number>();
  for (const { callId } of state.verifications) of.set(callId, (of.get(callId) ?? 0) + 1);
  return (is: Verification): Checked => {
    const call = state.activities[is.callId];
    const whole = call?.input.kind === 'command' ? call.input.command : is.command;
    const check = is.check ?? is.command;
    const counts = Object.fromEntries(
      (['passed', 'failed', 'skipped'] as const).flatMap((kind) =>
        is.counts?.[kind] ? [[kind, is.counts[kind]]] : [],
      ),
    );
    const numbers = Object.keys(counts).length > 0;
    const end = is.outcome === 'unknown' ? 'unknown' : is.outcome === 'fail' ? 'failed' : 'passed';
    const why = WHY.find(([caveat]) => is.caveats.includes(caveat))?.[1] ?? 'unread';
    const where =
      is.folder === null
        ? { name: '', inside: false }
        : is.folder && is.folder !== state.cwd
          ? is.folder.startsWith(`${state.cwd}/`)
            ? { name: pathIn(state, is.folder), inside: true }
            : { name: nameOf(is.folder), inside: false }
          : undefined;
    const raw = call?.eventIds.at(-1);
    return {
      is,
      run: {
        check,
        // Of several checks in one command each has its own name. One alone stands as it was typed.
        command: (of.get(is.callId) ?? 0) > 1 ? check : whole,
        at: is.at,
        end,
        ...(numbers ? { counts } : {}),
        ...(is.outcome === 'fail' && is.caveats.includes('failure-not-attributed')
          ? { among: (is.others ?? []).flatMap((one) => one.check ?? []) }
          : {}),
        ...(end === 'unknown' && !numbers ? { why } : {}),
        ...(end === 'unknown' && why === 'open' ? { since: is.startedAt ?? is.at } : {}),
        ...(isCut(whole) ? { half: true as const } : {}),
        ...(is.method === 'design' ? { tool: true as const } : {}),
        step: is.callId,
        ...(raw ? { raw } : {}),
        ...(is.outcome === 'partial' ? { broke: true as const } : {}),
        ...(is.caveats.includes('source-conflict') ? { conflict: true as const } : {}),
        ...(is.scope === 'partial' ? { part: true as const } : {}),
        ...(where ? { where } : {}),
        ...(is.outcome === 'fail' && is.failureExcerpt
          ? { printed: { text: is.failureExcerpt, more: whole.trim() !== check } }
          : {}),
      },
    };
  };
}

export const allRuns = (state: RunState): Checked[] => state.verifications.map(checkedBy(state));

/** Whether a later run is another try of an earlier one, whatever came out of it. */
const repeats = (later: Checked, earlier: Checked) =>
  closes({ ...later.is, outcome: 'pass' }, earlier.is);

/** The newest run of each check: those that no later one repeats. Newest first. */
function newestOfEach(runs: readonly Checked[]): Checked[] {
  const kept: Checked[] = [];
  for (const one of runs.toSorted((a, b) => compareRuns(b.is, a.is)))
    if (!kept.some((later) => repeats(later, one))) kept.push(one);
  return kept;
}

const rank = ({ run, is }: Checked) =>
  (run.end === 'failed' ? 0 : 2) + (is.method === 'test' ? 0 : 1);

/**
 * The last run of each check: failed ones first, tests before the rest, then the newest. Later tries
 * without a result stand at the run that they repeat. A run without a result stands alone only when
 * no other run of its check has one.
 */
export function lastRuns(runs: readonly Checked[]): Array<Checked & { last: Checked }> {
  const ended = runs.filter(({ run }) => run.why !== 'open');
  const known = newestOfEach(ended.filter(({ run }) => !run.why));
  const lost = ended.filter(({ run }) => run.why).toSorted((a, b) => compareRuns(a.is, b.is));
  const tries = new Map<Checked, Checked[]>();
  const alone: Checked[] = [];
  for (const one of lost) {
    const repeated = known.filter((run) => repeats(one, run));
    for (const run of repeated) tries.set(run, [...(tries.get(run) ?? []), one]);
    if (!repeated.length && !known.some((run) => repeats(run, one))) alone.push(one);
  }
  const order = (a: Checked, b: Checked) =>
    rank(a) - rank(b) ||
    (a.is.callId === b.is.callId ? (a.is.place ?? 0) - (b.is.place ?? 0) : compareRuns(b.is, a.is));
  return [...known.sort(order), ...newestOfEach(alone).sort(order)].map((one) => {
    const list = tries.get(one) ?? [];
    const last = list.at(-1);
    const why = last?.run.why;
    return last && why
      ? { ...one, last, run: { ...one.run, again: { times: list.length, at: last.run.at, why } } }
      : { ...one, last: one };
  });
}

export function short({ check, command, at, end, counts, among, why, since, half, tool }: Run) {
  const all: ShortRun = { check, command, at, end, counts, among, why, since, half, tool };
  return JSON.parse(JSON.stringify(all)) as ShortRun;
}

/** Files that this session changed for sure, and those of which only the words of a command tell. */
export function changedFiles(state: RunState) {
  const { scratch } = judgeSession(state);
  const root = state.worktree?.root ?? state.repoRoot ?? state.cwd;
  const inside = ({ path }: FileState) => !path.startsWith('/') || path.startsWith(`${root}/`);
  const all = Object.values(state.files).sort((a, b) => b.lastChangeSeq - a.lastChangeSeq);
  const kept = all.filter((file) => inside(file) && !scratch.has(file.path));
  const beyond = all.filter((file) => !inside(file) && !file.inferred);
  return {
    sure: kept.filter((file) => !file.inferred),
    perhaps: kept.filter((file) => file.inferred),
    beyond: {
      files: beyond.length,
      scratch: beyond.filter((file) => scratch.has(file.path)).length,
      paths: beyond.map((file) => file.path),
    },
  };
}
type Changed = ReturnType<typeof changedFiles>;

export function sumOf(files: readonly FileState[], perhaps: number): FileSum {
  const total = (of: (file: FileState) => number) => files.reduce((sum, one) => sum + of(one), 0);
  return {
    files: files.length,
    made: total((one) => (one.made && !one.gone ? 1 : 0)),
    gone: total((one) => (one.gone ? 1 : 0)),
    perhaps,
    added: total((one) => one.linesAdded),
    removed: total((one) => one.linesRemoved),
    ...(files.some((one) => one.linesUnknown || one.linesRemovedUnknown)
      ? { least: true as const }
      : {}),
  };
}

const kindOf = (state: RunState, file: FileState) =>
  groupOf(state, file) === 'document' ? ('text' as const) : ('code' as const);

export function changedFile(state: RunState, file: FileState, late?: string): ChangedFile {
  const call = state.activities[file.lastCallId];
  const raw = call?.eventIds.at(-1);
  const from = call?.writes?.files.find((one) => one.path === file.path)?.movedFrom;
  return {
    path: pathIn(state, file.path),
    at: file.lastChangedAt,
    kind: kindOf(state, file),
    step: file.lastCallId,
    ...(raw ? { raw } : {}),
    ...(file.made && !file.gone ? { made: true } : {}),
    ...(file.gone ? { gone: true } : {}),
    ...(from ? { from: pathIn(state, from) } : {}),
    added: file.linesAdded,
    removed: file.linesRemoved,
    ...(file.linesUnknown || file.linesRemovedUnknown ? { least: true } : {}),
    changes: file.changeCount,
    ...(late ? { late } : {}),
    ...(file.userModifiedBefore ? { yours: true } : {}),
    ...(isSensitivePath(file.path) ? { withheld: true } : {}),
    ...(file.lastHunks?.length && !isSensitivePath(file.path) ? { hunks: file.lastHunks } : {}),
  };
}

/** Commands that may have written files that nobody listed, each once. */
export function writers(list: NonNullable<RunState['unreadChanges']>): Wrote[] {
  const out = new Map<string, Wrote>();
  for (const { what, callId, path } of list) {
    if (path !== undefined) continue;
    out.set(what, { what, times: (out.get(what)?.times ?? 0) + 1, step: callId });
  }
  return [...out.values()];
}

/** What came after a run, as far as today's judges and the daemon know it. */
export function cameAfter(
  state: RunState,
  { is }: Checked,
  { sure, perhaps }: Changed,
  { pauses = [], others = [] }: Around,
): After {
  const later = sure.filter((file) => !beganAfter(is, file));
  const unread = (state.unreadChanges ?? []).filter((one) =>
    one.callId === is.callId
      ? one.place > (is.place ?? 0)
      : one.at > is.at || (one.at === is.at && one.seq > is.seq),
  );
  const named = new Set([
    ...perhaps.filter((file) => !beganAfter(is, file)).map((file) => file.path),
    ...unread.flatMap((one) => one.path ?? []),
  ]);
  for (const { path } of later) named.delete(path);
  const changed = most(later);
  const guessed = most([...named].map((path) => pathIn(state, path)));
  const wrote = most(writers(unread));
  const theirs = most(others.filter((one) => one.at > (is.startedAt ?? is.at)));
  return {
    changed: changed.list.map((file) => ({
      path: pathIn(state, file.path),
      at: file.lastChangedAt,
      kind: kindOf(state, file),
      ...(file.gone ? { gone: true as const } : {}),
    })),
    ...(changed.left ? { more: changed.left } : {}),
    perhaps: guessed.list,
    wrote: wrote.list,
    others: theirs.list,
    ...lessOf({ perhaps: guessed.left, wrote: wrote.left, others: theirs.left }),
    pauses: pauses.filter((one) => one.to > is.at).length,
  };
}

/** Checks that began and have no end in the record. */
function startedChecks(state: RunState, runs: readonly Checked[]): Facts['started'] {
  const known = new Set(runs.map(({ is }) => is.callId));
  const open = runs
    .filter(({ run }) => run.why === 'open')
    .map(({ run }) => ({ label: run.check, at: run.since ?? run.at, step: run.step }));
  const others = Object.values(state.activities).flatMap((call) => {
    const { callId, input, endedAt, status, result, startedAt } = call;
    if (input.kind !== 'command' || known.has(callId) || callId === state.waiting?.callId)
      return [];
    if (endedAt && !(status === 'unknown' && !result)) return [];
    const [check] = plannedChecks(input.command, input.cwd ?? state.cwd);
    return check ? [{ label: check.check, at: startedAt, step: callId }] : [];
  });
  return [...open, ...others]
    .map(({ step, ...one }) => ({ ...one, ...(step ? { step } : {}) }))
    .sort((a, b) => b.at.localeCompare(a.at));
}

/** The runs of a session, with what came after them, and what is known when there are none. */
export function runFacts(state: RunState, files: Changed, around: Around) {
  const runs = allRuns(state);
  const all = lastRuns(runs);
  const shown = most(all, RUNS);
  const after: After[] = [];
  const places = new Map<string, number>();
  const placeOf = (run: Checked) => {
    const came = cameAfter(state, run, files, around);
    const key = JSON.stringify(came);
    const place = places.get(key) ?? after.push(came) - 1;
    places.set(key, place);
    return place;
  };
  const list = shown.list.map(({ run, last, is }): Run => {
    const place = placeOf({ run, is });
    return { ...run, after: place, late: last.is === is ? place : placeOf(last) };
  });
  // A file is late for the first check of the page after whose last run it changed.
  const late = new Map<string, string>();
  for (const { run, last } of shown.list)
    for (const file of files.sure)
      if (!late.has(file.path) && !beganAfter(last.is, file)) late.set(file.path, run.check);
  return { runs: list, more: shown.left, after, late, started: startedChecks(state, runs) };
}
