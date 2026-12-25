import type {
  After,
  ChangedFile,
  Counts,
  Facts,
  FileChange,
  FileSum,
  OtherChange,
  Run,
  ShortRun,
  Why,
  Wrote,
} from '@salidium/protocol';
import { unseenChanges } from '../projections/unseenChanges.ts';
import { isSensitivePath } from '../redaction/sensitivePaths.ts';
import { groupOf, scratchFiles } from '../state/fileGroups.ts';
import type {
  Activity,
  FileState,
  RunState,
  UnreadChange,
  Verification,
} from '../state/runState.ts';
import { type PlannedCheck, plannedChecks } from '../verification/classifyCommand.ts';
import { isWithinFolder, pathBelow, resolveFolder } from '../verification/folders.ts';
import { beganAfter, closes, compareRuns } from '../verification/judgeRuns.ts';
import { essenceOf, familyOf } from '../verification/sameCheck.ts';
import { cut, visible } from './answerText.ts';
import { lessOf, most } from './size.ts';
import { isCut, isWhole, isWithheld, lastPrinted, readable, type Told } from './told.ts';

// What the judges of today say, in the shape of the page. This file goes when they do. It judges no
// command itself: where today's judges do not know something, it stays unsaid.

/** What only the daemon knows about a session. */
export interface Around extends Told {
  /** Times in which the person had paused Salidium. */
  pauses?: Facts['pauses'];
  /** Files that other sessions changed in the same folder. */
  others?: OtherChange[];
}

export const pathIn = ({ cwd }: Pick<RunState, 'cwd'>, path: string): string =>
  cwd && isWithinFolder(cwd, path) ? pathBelow(cwd, path) : path;
export const nameOf = (path: string): string => path.split(/[\\/]/).findLast(Boolean) ?? path;
/** Earlier first. Times are texts of one form, so they compare as such. */
export const byTime = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

// ---- Steps

const isScript = ({ toolName, input }: Activity) => toolName === 'exec' && input.kind === 'other';

/**
 * The scripts in which other steps of these ran. Codex starts its commands and changes from a script
 * and records each of them on its own, so the script is no step beside them. One without such a step
 * stays, because something may have happened in it.
 */
export function scriptsWithSteps(calls: readonly Activity[]): ReadonlySet<string> {
  const [out, open] = [new Set<string>(), new Map<string | undefined, Activity>()];
  if (!calls.some(isScript)) return out;
  const inOrder = calls.toSorted(
    (a, b) => byTime(a.startedAt, b.startedAt) || Number(isScript(b)) - Number(isScript(a)),
  );
  for (const call of inOrder) {
    const around = open.get(call.agentId);
    if (isScript(call)) open.set(call.agentId, call);
    else if (around && call.startedAt <= (around.endedAt ?? call.startedAt)) out.add(around.callId);
  }
  return out;
}

// ---- Runs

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

/** A run of a check, with how it ended. `why`: no result is known, and no numbers were printed. */
export interface Checked {
  is: Verification;
  end: ShortRun['end'];
  counts?: Counts;
  why?: Why;
}

/** Whether nothing of what a call printed was kept. */
function keptNothing(call: Activity | undefined): boolean {
  const { errorExcerpt, result } = call ?? {};
  if (result?.kind === 'command') return isWithheld(result.outputExcerpt);
  return isWithheld(result?.kind === 'generic' ? result.excerpt : errorExcerpt);
}

export function allRuns({ verifications, activities }: RunState): Checked[] {
  return verifications.map((is) => {
    const kinds = (['passed', 'failed', 'skipped'] as const).filter((kind) => is.counts?.[kind]);
    const counts = Object.fromEntries(kinds.map((kind) => [kind, is.counts?.[kind]])) as Counts;
    const end = is.outcome === 'unknown' ? 'unknown' : is.outcome === 'fail' ? 'failed' : 'passed';
    // Two records that contradict each other leave no result, and nothing broke the run off.
    const known = is.caveats.includes('source-conflict')
      ? 'unread'
      : WHY.find(([caveat]) => is.caveats.includes(caveat))?.[1];
    const why = known ?? (keptNothing(activities[is.callId]) ? 'withheld' : 'unread');
    return {
      is,
      end,
      ...(kinds.length ? { counts } : {}),
      ...(end === 'unknown' && !kinds.length ? { why } : {}),
    };
  });
}

/** The judge joins the names of runs that he cannot tell apart. */
const partsOf = ({ check, command }: Verification) => (check ?? command).split(' + ');
/** What a check is called on the page. Some name a hundred files. */
const named = (check: string) => cut(check, 200);
const nameOfRun = ({ is }: Checked) => named(is.check ?? is.command);

/** A command as far as it is recorded: from its event when it is too long for the state. */
export function commandOf({ input, callId }: Activity, { commands }: Told): string | undefined {
  if (input.kind !== 'command') return undefined;
  return input.command.endsWith('…') ? (commands?.get(callId) ?? input.command) : input.command;
}

/** The checks of a run in its command, where the judge finds them. */
interface Places {
  whole: string;
  all: readonly PlannedCheck[];
  own: readonly PlannedCheck[];
  /** The folder in which the command began. */
  from: string | undefined;
}

function placesOf(state: RunState, { is }: Checked, told: Told): Places | undefined {
  const call = state.activities[is.callId];
  const whole = call && commandOf(call, told);
  if (call?.input.kind !== 'command' || whole === undefined) return undefined;
  const from = call.input.cwd ?? state.cwd;
  const all = call.reading?.checks ?? plannedChecks(whole, from, true);
  const last = all.find(({ place }) => place === is.place);
  const parts = partsOf(is);
  const own = all.filter(
    (one) =>
      last && one.place <= last.place && one.method === last.method && parts.includes(one.check),
  );
  return { whole, all, own, from };
}

/**
 * The piece of a command that holds a run, as it was typed. The judge says where a check begins and
 * names it without its wrappers, so the piece goes on to the last of his words. He has to find the
 * same checks in the piece alone, else the whole command stands there. Of a check behind the end of
 * what is recorded only its name is known.
 */
function pieceOf({ whole, own }: Pick<Places, 'whole' | 'own'>): string {
  const [first, last] = [own[0], own.at(-1)];
  if (!first || !last) return whole;
  if (first.place >= whole.length) return `${own.map(({ check }) => check).join(' … ')}…`;
  let end = last.place;
  for (const word of last.check.split(/\s+/)) {
    const at = whole.indexOf(word, end);
    if (at < 0) return whole;
    end = at + word.length;
  }
  // A name between quotes loses them, and the one behind it belongs to the piece.
  const quote = whole[end];
  if (quote === '"' || quote === "'")
    if (whole.slice(last.place, end).split(quote).length % 2 === 0) end += 1;
  const piece = whole.slice(first.place, end);
  const found = plannedChecks(piece, undefined, true);
  const isSame =
    found.length === own.length && own.every((one, at) => one.check === found[at]?.check);
  return isSame ? piece : whole;
}

/** The other checks of a failed command, when the record does not say which one failed. */
const amongOf = ({ is }: Checked): string[] | undefined =>
  is.outcome === 'fail' && is.caveats.includes('failure-not-attributed')
    ? (is.others ?? []).flatMap(({ check }) => (check ? [named(check)] : []))
    : undefined;
/** Where another step of the command may have failed, all of it stands there and has to run again. */
const isShared = (one: Checked) => amongOf(one) !== undefined || one.why === 'missing';

/** So many names of other checks stand at a run. The rest is counted. */
const NAMED = 3;

/** A word that no command has. At the end of one it belongs to its last step. */
const LAST = '--last-step-of-salidium';

/**
 * Whether a command that ended with an error, although its check printed only passes, can have
 * failed anywhere else. The last step gives the command its exit code.
 */
function brokeOf({ is }: Checked, places: Places | undefined): Pick<ShortRun, 'broke'> {
  if (is.outcome !== 'partial') return {};
  const last = places?.own.at(-1);
  if (!places || !last || last.hiddenBy) return { broke: 'command' };
  const longer = plannedChecks(`${places.whole.trimEnd()} ${LAST}`, undefined, true).at(-1);
  const isLast = longer?.place === last.place && longer.check.endsWith(LAST);
  return { broke: isLast ? 'check' : 'command' };
}

/** So many characters of a command stand at a step, at an earlier request and in a row. */
const SHORT = 300;

/** A command to show and to run again. `half`: it is not here to its end, or not as it was. */
const shownCommand = (command: string, longest: number): Pick<ShortRun, 'command' | 'half'> => {
  const text = readable(command);
  const isLong = text.length > longest;
  return {
    command: isLong ? `${text.slice(0, longest)}…` : text,
    ...(isLong || !isWhole(command) ? { half: true } : {}),
  };
};

/** `tries`: later runs of the same check without a result, the newest first. */
export function shortRun(
  state: RunState,
  one: Checked,
  told: Told,
  { tries = [], longest = SHORT }: { tries?: readonly Checked[]; longest?: number } = {},
): ShortRun {
  const { is, end, counts, why } = one;
  const places = placesOf(state, one, told);
  const among = amongOf(one);
  const command = isShared(one) ? places?.whole : places && pieceOf(places);
  const [again] = tries;
  return {
    check: nameOfRun(one),
    ...shownCommand(command ?? is.command, longest),
    at: is.at,
    end,
    ...(counts ? { counts } : {}),
    ...(among ? { among: among.slice(0, NAMED) } : {}),
    ...(among && among.length > NAMED ? { amongMore: among.length - NAMED } : {}),
    ...brokeOf(one, places),
    ...(is.caveats.includes('source-conflict') ? { conflict: true } : {}),
    // Of a run without a result nobody knows what it covered.
    ...(is.scope === 'partial' && is.method === 'test' && !why ? { part: true } : {}),
    ...whereOf(state, is),
    ...(again?.why ? { again: { times: tries.length, at: again.is.at, why: again.why } } : {}),
    ...(why ? { why } : {}),
    ...(why === 'open' ? { since: is.startedAt ?? is.at } : {}),
    ...(is.method === 'design' ? { tool: true } : {}),
  };
}

/** A path that a shell takes as it stands. */
const PLAIN_PATH = /^[\w@%+=:,./-]+$/;

/**
 * What runs a check again from the folder of the session. Its own piece does when nothing stands
 * before it, because a `cd`, a variable or a bracket would. Else all of the command does.
 */
function rerunOf(
  { cwd }: RunState,
  run: Checked,
  places: Places | undefined,
  longest: number,
): Pick<Run, 'rerun'> {
  if (!places || run.is.method === 'design' || !isWhole(places.whole)) return {};
  const { whole, own, from } = places;
  const piece = pieceOf(places).trim();
  const isAlone = own[0] && !isShared(run) && !whole.slice(0, own[0].place).trim();
  const text = isAlone ? piece : whole.trim();
  // A command that began in another folder needs its way there.
  const folder = from && cwd && from !== cwd ? pathIn({ cwd }, from) : '';
  if (from !== cwd && !PLAIN_PATH.test(folder)) return {};
  const command = folder ? `cd ${folder} && ${text}` : text;
  // A hidden sign would run without having been seen.
  if (command.length > longest || visible(command) !== command) return {};
  return { rerun: { command, ...(own.length && text === piece ? {} : { entire: true }) } };
}

/** Where a run took place, when that was not the folder of the session. */
function whereOf({ cwd }: RunState, { folder }: Verification): Pick<Run, 'where'> {
  if (folder === undefined || folder === cwd) return {};
  if (folder === null) return { where: { name: '', inside: false } };
  if (!cwd || !isWithinFolder(cwd, folder))
    return { where: { name: nameOf(folder), inside: false } };
  const name = pathBelow(cwd, folder);
  return name ? { where: { name, inside: true } } : {};
}

/** What a failed run printed: the last 800 characters, which is what the judge keeps. */
function printedBy(
  state: RunState,
  { is }: Checked,
  places: Places | undefined,
): Pick<Run, 'printed'> {
  if (is.outcome !== 'fail') return {};
  const { own = [], all = [], whole = '' } = places ?? {};
  const later = own.at(-1)?.hiddenBy;
  const more =
    !own.length ||
    isCut(whole) ||
    all.length > own.length ||
    Boolean(own[0]?.afterOtherWork) ||
    (later !== undefined && later !== 'pipe' && later !== 'negation');
  if (keptNothing(state.activities[is.callId]))
    return { printed: { text: '', more, withheld: true } };
  const { failureExcerpt: end = '' } = is;
  const { text, tail } = lastPrinted(end, end.length >= 800);
  if (!text.trim()) return {};
  return { printed: { text, more: is.method !== 'design' && more, ...(tail ? { tail } : {}) } };
}

function wholeRun(
  state: RunState,
  { run, tries }: LastRun,
  told: Told,
  longest: number,
): Omit<Run, 'after'> {
  const { is } = run;
  const raw = state.activities[is.callId]?.eventIds.at(-1);
  const places = placesOf(state, run, told);
  return {
    ...shortRun(state, run, told, { tries, longest }),
    step: is.callId,
    ...(raw ? { raw } : {}),
    ...rerunOf(state, run, places, longest),
    ...printedBy(state, run, places),
  };
}

/** Whether a later run is another try of one check of an earlier one, whatever came out of it. */
const triesAgain = ({ is: later }: Checked, { is: earlier }: Checked, check: string) =>
  partsOf(later).some((part) =>
    closes({ ...later, check: part, outcome: 'pass' }, { ...earlier, check }),
  );

type Folder = Verification['folder'];
const folderKey = (folder: Folder): Folder =>
  folder && (resolveFolder(undefined, folder) ?? folder).replace(/\/$/, '');

/** Where a later run may have covered this folder: there, above it, or in one that is not recorded. */
function foldersOver(folder: Folder): Folder[] {
  const own = folderKey(folder);
  if (typeof own !== 'string') return [undefined, own];
  const names = own.split('/');
  return [undefined, ...names.map((_, at) => names.slice(0, at + 1).join('/'))];
}

/** Runs by what can be compared with them, because comparing all with all holds everything else up. */
class Known {
  /** By check, and those that are no part by the family of their check. Then by folder. */
  readonly #runs = new Map<string, Map<Folder, Checked[]>>();

  constructor(runs: readonly Checked[] = []) {
    for (const run of runs) this.add(run);
  }

  add(run: Checked): void {
    const { method, scope } = run.is;
    const folder = folderKey(run.is.folder);
    for (const check of partsOf(run.is)) {
      const keys = [essenceOf({ method, check })];
      if (scope !== 'partial') keys.push(`all ${familyOf({ method, check })}`);
      for (const key of keys) {
        const folders = this.#runs.get(key) ?? new Map<Folder, Checked[]>();
        this.#runs.set(key, folders);
        const runs = folders.get(folder);
        if (runs) runs.push(run);
        else folders.set(folder, [run]);
      }
    }
  }

  /** Runs that may be another try of one check of this run. */
  #near({ is: { method, folder } }: Checked, check: string): Checked[] {
    return [essenceOf({ method, check }), `all ${familyOf({ method, check })}`].flatMap((key) => {
      const folders = this.#runs.get(key);
      if (!folders) return [];
      if (folder === undefined) return [...folders.values()].flat();
      return foldersOver(folder).flatMap((one) => folders.get(one) ?? []);
    });
  }

  /** Whether each check of this run ran again later. */
  repeat(run: Checked): boolean {
    return partsOf(run.is).every((check) =>
      this.#near(run, check).some((later) => triesAgain(later, run, check)),
    );
  }

  /** The runs that each repeat all of this one. */
  triesOf(run: Checked): Set<Checked> {
    const parts = partsOf(run.is);
    const near = this.#near(run, parts[0] ?? '');
    return new Set(near.filter((later) => parts.every((one) => triesAgain(later, run, one))));
  }
}

/** Of runs in their order, the newest first, those that no later one repeats. */
function lastOfEach(runs: readonly Checked[]): Checked[] {
  const known = new Known();
  return runs.filter((run) => {
    if (known.repeat(run)) return false;
    known.add(run);
    return true;
  });
}

/** Failed ones first. Where a step that is no check may have failed instead, that says less. */
const rank = (run: Checked) =>
  (run.end !== 'failed' ? 4 : amongOf(run)?.length === 0 ? 2 : 0) +
  (run.is.method === 'test' ? 0 : 1);
/** Then tests before the rest, then the newest, and in one command as they ran. */
const inOrder = (a: Checked, b: Checked) =>
  rank(a) - rank(b) ||
  (a.is.callId === b.is.callId ? (a.is.place ?? 0) - (b.is.place ?? 0) : compareRuns(b.is, a.is));
const newestFirst = (a: Checked, b: Checked) => compareRuns(b.is, a.is);

/** The last run of a check, and its later tries without a result, the newest first. */
export interface LastRun {
  run: Checked;
  tries: Checked[];
}

/**
 * The last run of each check. Later tries without a result stand at the run that they repeat, and for
 * themselves only when no run of their check has a result. One that is still open is no run yet.
 */
export function lastRuns(runs: readonly Checked[]): LastRun[] {
  const newest = runs.toSorted(newestFirst);
  const known = lastOfEach(newest.filter(({ why }) => !why));
  // Runs without a result, those of one check together under the newest of them.
  const alike = new Map<Checked, Checked[]>();
  const newestOf = new Map<string, Checked>();
  for (const run of newest) {
    const { is, why } = run;
    if (!why || why === 'open') continue;
    const key = [is.check ?? is.command, is.folder, is.method, is.scope].join('\0');
    const last = newestOf.get(key) ?? run;
    newestOf.set(key, last);
    const list = alike.get(last);
    if (list) list.push(run);
    else alike.set(last, [run]);
  }
  const open = new Known([...alike.keys()]);
  const tries = new Map<Checked, Checked[]>();
  const told = new Set<Checked>();
  for (const run of known) {
    const later = [...open.triesOf(run)].flatMap((last) => {
      told.add(last);
      return (alike.get(last) ?? []).filter((one) => compareRuns(one.is, run.is) > 0);
    });
    if (later.length) tries.set(run, later);
  }
  const all = new Known(known);
  const alone = [...alike.keys()].filter((last) => !told.has(last) && !all.repeat(last));
  return [...known.sort(inOrder), ...lastOfEach(alone.sort(newestFirst)).sort(inOrder)].map(
    (run) => ({ run, tries: (tries.get(run) ?? []).sort(newestFirst) }),
  );
}

/** Checks that began and have no end in the record, the newest first. */
function startedChecks(state: RunState, runs: readonly Checked[]): Facts['started'] {
  const known = new Set(runs.map(({ is }) => is.callId));
  const open = runs.flatMap((run) =>
    run.why === 'open'
      ? [{ label: nameOfRun(run), at: run.is.startedAt ?? run.is.at, step: run.is.callId }]
      : [],
  );
  const calls = Object.values(state.activities).flatMap((call) => {
    const { callId, input, endedAt, status, result, startedAt, reading } = call;
    if (input.kind !== 'command' || known.has(callId) || callId === state.waiting?.callId)
      return [];
    if (endedAt && !(status === 'unknown' && !result)) return [];
    const checks = reading?.checks ?? plannedChecks(input.command, input.cwd ?? state.cwd);
    const label = checks.find((check) => !check.script)?.check;
    return label ? [{ label: named(label), at: startedAt, step: callId }] : [];
  });
  return [...open, ...calls].sort((a, b) => byTime(b.at, a.at));
}

// ---- Files

/** What a session changed, for sure and perhaps. */
export interface Work {
  /** Files of the project, in the order in which they changed first. */
  sure: FileState[];
  /** Of these only the words of a command tell. */
  perhaps: FileState[];
  /** Changed outside of the project, `scratch` of them in folders for temporary files. */
  beyond: { files: number; scratch: number; paths: string[] };
  /** Commands and tools that may have written more. With a path: that file. */
  unread: Array<
    Pick<UnreadChange, 'what' | 'callId' | 'path' | 'place' | 'at' | 'seq'> & { tool?: true }
  >;
  /** By the path that a file has now: its changes, and the path that it had first. */
  changes: Map<string, Listed[]>;
  from: Map<string, string>;
}

/** One change of a file, by the record of the call that made it. The state keeps no lines here. */
export interface Listed {
  callId: string;
  turnId: string | undefined;
  change: FileChange;
}

/**
 * What a call changed, as far as its record lists it. A file that Git moved stands there twice, as a
 * new one and as a deleted one, and is not new. That it moved may stand in the words alone.
 */
function changesOf({ result, writes, status }: Activity): FileChange[] {
  const all =
    result?.kind === 'fileChanges'
      ? result.changes.filter((change) => change.applied)
      : result?.kind === 'command'
        ? (result.changed?.files ?? [])
        : [];
  const moves = new Map<string, string>();
  for (const { path, movedFrom } of writes?.files ?? []) if (movedFrom) moves.set(path, movedFrom);
  const gone = new Map(all.flatMap((one) => (one.change === 'delete' ? [[one.path, one]] : [])));
  const listed = all.map((change): FileChange => {
    const from = change.change === 'add' ? moves.get(change.path) : undefined;
    const old = from && gone.get(from);
    moves.delete(change.path);
    if (!old) return change;
    gone.delete(from);
    const more = change.linesAdded - old.linesRemoved;
    return {
      ...change,
      ...{ change: 'move', movedFrom: from },
      ...{ linesAdded: Math.max(0, more), linesRemoved: Math.max(0, -more) },
      ...(more || old.linesUnknown ? { linesUnknown: true } : {}),
    };
  });
  const onlyTold = status === 'completed' ? [...moves] : [];
  return [
    ...listed.filter((one) => one.change !== 'delete' || gone.has(one.path)),
    ...onlyTold.map(
      ([path, movedFrom]): FileChange => ({
        ...{ path, movedFrom, change: 'move', applied: true },
        ...{ linesAdded: 0, linesRemoved: 0 },
      }),
    ),
  ];
}

const hasOnlyMoved = ({ change }: Listed) =>
  change.movedFrom !== undefined &&
  !(change.linesAdded || change.linesRemoved || change.linesUnknown);

/** Follows each file through its changes and moves. */
function historyOf(state: RunState): Pick<Work, 'changes' | 'from'> {
  const [changes, from] = [new Map<string, Listed[]>(), new Map<string, string>()];
  for (const id of state.activityOrder) {
    const call = state.activities[id];
    for (const change of call ? changesOf(call) : []) {
      const path = pathIn(state, change.path);
      const old = change.movedFrom && pathIn(state, change.movedFrom);
      const list = changes.get(path) ?? changes.get(old ?? path) ?? [];
      if (old) {
        const first = from.get(old) ?? old;
        for (const name of [old, path]) from.delete(name);
        if (first !== path) from.set(path, first);
        changes.delete(old);
      }
      changes.set(path, list);
      list.push({ callId: id, turnId: call?.turnId, change });
    }
  }
  return { changes, from };
}

export function workOf(state: RunState): Work {
  const scratch = scratchFiles(state);
  const root = state.worktree?.root ?? state.repoRoot ?? state.cwd;
  const isInside = ({ path }: FileState) =>
    !root || isWithinFolder(root, path) || !/^(?:[\\/]|[A-Za-z]:)/.test(path);
  const all = Object.values(state.files).sort((a, b) => byTime(a.firstChangedAt, b.firstChangedAt));
  const kept = all.filter((file) => isInside(file) && !scratch.has(file.path));
  const sure = kept.filter((file) => !file.inferred);
  const beyond = all.filter((file) => !isInside(file) && !file.inferred);
  const unread = state.unreadChanges ?? [];
  const known = new Set(unread.map(({ callId }) => callId));
  // That no code changed is said of all that ran, so there each command counts that may write.
  const noCode = sure.every((file) => kindOf(state, file) === 'text');
  const scripts = scriptsWithSteps(Object.values(state.activities));
  const unseen = unseenChanges(state).flatMap(({ what, callId, tool }) => {
    const call = state.activities[callId];
    if (!call || known.has(callId) || scripts.has(callId) || !(tool || noCode)) return [];
    const [at, seq] = [call.endedAt ?? call.startedAt, call.seqCompleted ?? call.seqCalled];
    return [{ what, callId, at, seq, place: 0, ...(tool ? { tool } : {}) }];
  });
  return {
    sure,
    perhaps: kept.filter((file) => file.inferred),
    beyond: {
      files: beyond.length,
      scratch: beyond.filter((file) => scratch.has(file.path)).length,
      paths: beyond.map((file) => file.path),
    },
    unread: [...unread, ...unseen],
    ...historyOf(state),
  };
}

const isFloor = (file: FileState) => Boolean(file.linesUnknown || file.linesRemovedUnknown);
/** Of a file that is new here the lines count as it stands now, of others those of each change. */
export const linesOf = (file: FileState) => ({
  ...(file.made && !file.gone && !isFloor(file)
    ? { added: Math.max(0, file.linesAdded - file.linesRemoved), removed: 0 }
    : { added: file.linesAdded, removed: file.linesRemoved }),
  ...(isFloor(file) ? { least: true as const } : {}),
});

export function sumOf(
  files: ReadonlyArray<{
    made?: boolean;
    gone?: boolean;
    added: number;
    removed: number;
    least?: true;
  }>,
  perhaps: number,
): FileSum {
  return {
    files: files.length,
    made: files.filter((one) => one.made && !one.gone).length,
    gone: files.filter((one) => one.gone).length,
    perhaps,
    added: files.reduce((sum, one) => sum + one.added, 0),
    removed: files.reduce((sum, one) => sum + one.removed, 0),
    ...(files.some((one) => one.least) ? { least: true as const } : {}),
  };
}

const kindOf = (state: RunState, file: FileState) =>
  groupOf(state, file) === 'document' ? ('text' as const) : ('code' as const);

/** The state keeps so many pieces of the last change of a file. */
const PIECES = 20;

/**
 * The lines of the last change that was more than a move. The state keeps those of an earlier one
 * when the last came without lines, so their number has to be the one that the last change has.
 */
function lastLines(
  { lastHunks: hunks = [], lastCallId }: FileState,
  changes: readonly Listed[],
): Pick<ChangedFile, 'hunks' | 'left'> {
  if (changes.at(-1)?.callId !== lastCallId) return {};
  const last = changes.findLast((one) => !hasOnlyMoved(one))?.change;
  if (!last) return { hunks: [] };
  if (!hunks.length || last.linesUnknown) return {};
  const lines = hunks.flatMap((hunk) => hunk.lines);
  const missing = (sign: '+' | '-', of: number) =>
    of - lines.filter((one) => one[0] === sign).length;
  const removed = last.linesRemovedUnknown ? 0 : missing('-', last.linesRemoved);
  const rest = [missing('+', last.linesAdded), removed];
  if (rest.every((n) => n === 0)) return { hunks };
  const isCut = hunks.length === PIECES && rest.every((n) => n >= 0);
  return isCut ? { hunks, left: 1 } : {};
}

export function changedFile(
  state: RunState,
  file: FileState,
  work: Pick<Work, 'changes' | 'from'>,
  late?: string,
): ChangedFile {
  const raw = state.activities[file.lastCallId]?.eventIds.at(-1);
  const path = pathIn(state, file.path);
  const changes = work.changes.get(path) ?? [];
  // A new file has no earlier place, and one that another file replaced did not come from there.
  const from = file.kinds.includes('move') && !file.made ? work.from.get(path) : undefined;
  const isSecret = isSensitivePath(file.path);
  return {
    path,
    at: file.lastChangedAt,
    kind: kindOf(state, file),
    step: file.lastCallId,
    ...(raw ? { raw } : {}),
    ...(file.made && !file.gone ? { made: true } : {}),
    ...(file.gone ? { gone: true } : {}),
    ...(from ? { from } : {}),
    ...linesOf(file),
    changes: Math.max(1, file.changeCount - changes.filter(hasOnlyMoved).length),
    ...(late ? { late } : {}),
    ...(file.userModifiedBefore ? { yours: true } : {}),
    ...(isSecret ? { withheld: true } : {}),
    ...(isSecret ? {} : lastLines(file, changes)),
  };
}

/** Commands and tools that may have written files that nobody listed, each once. */
export function writers(state: RunState, list: Work['unread'], told: Told): Wrote[] {
  const out = new Map<string, Wrote>();
  for (const { what, callId, path, place, tool } of list) {
    if (path !== undefined) continue;
    // Where core has no name for the program it says "a script". Then the command stands for itself,
    // from the place on where it may write.
    const call = what.startsWith('a ') ? state.activities[callId] : undefined;
    const typed = call && commandOf(call, told);
    const name = cut(readable(typed?.slice(place) || typed || what).replace(/\s+/g, ' '), 80);
    const times = (out.get(name)?.times ?? 0) + 1;
    out.set(name, { what: name, times, step: callId, ...(tool ? { tool } : {}) });
  }
  return [...out.values()];
}

// ---- What came after a run

/** The limits of one answer, in entries. */
export interface Size {
  /** Checks, and characters of their commands together. */
  runs: number;
  commands: number;
  /** Entries of each list that has no limit of its own. */
  list: number;
}

function cameAfter(
  state: RunState,
  { is }: Checked,
  work: Work,
  around: Around,
  size: Size,
): After {
  const { pauses = [], others = [] } = around;
  const later = work.sure.filter((file) => !beganAfter(is, file));
  const unread = work.unread.filter((one) =>
    one.callId === is.callId
      ? one.place > (is.place ?? 0)
      : one.at > is.at || (one.at === is.at && one.seq > is.seq),
  );
  const told = new Set(unread.map((one) => one.path));
  const guessed = most(
    [
      ...work.sure.filter((file) => told.has(file.path) && beganAfter(is, file)),
      ...work.perhaps.filter((file) => told.has(file.path) || !beganAfter(is, file)),
    ],
    size.list,
  );
  // Code first, because a text says nothing against the run. Then in their order again.
  const kinds = new Map(later.map((file) => [file, kindOf(state, file)]));
  const changed = most(
    [
      ...later.filter((file) => kinds.get(file) === 'code'),
      ...later.filter((file) => kinds.get(file) !== 'code'),
    ],
    size.list,
  );
  const shown = new Set(changed.list);
  const wrote = most(writers(state, unread, around), size.list);
  const theirs = most(
    others.filter((one) => one.at > (is.startedAt ?? is.at)),
    size.list,
  );
  return {
    changed: later
      .filter((file) => shown.has(file))
      .map((file) => ({
        path: pathIn(state, file.path),
        at: file.lastChangedAt,
        kind: kinds.get(file) ?? 'code',
        ...(file.gone ? { gone: true as const } : {}),
      })),
    ...(changed.left ? { more: changed.left } : {}),
    perhaps: guessed.list.map((file) => pathIn(state, file.path)),
    wrote: wrote.list,
    others: theirs.list,
    ...lessOf({ perhaps: guessed.left, wrote: wrote.left, others: theirs.left }),
    pauses: pauses.filter((one) => one.to > is.at).length,
  };
}

/** The check after whose last run each file changed: the first one in the order of the page. */
export function lateFiles(list: readonly LastRun[], { sure }: Work): Map<string, string> {
  const late = new Map<string, string>();
  for (const { run, tries } of list)
    for (const file of sure)
      if (!late.has(file.path) && !beganAfter((tries[0] ?? run).is, file))
        late.set(file.path, nameOfRun(run));
  return late;
}

/** The runs of a session with what came after them. Runs with the same later changes share those. */
export function runFacts(
  state: RunState,
  runs: readonly Checked[],
  last: readonly LastRun[],
  work: Work,
  around: Around,
  size: Size,
): Pick<Facts, 'runs' | 'more' | 'after' | 'started'> {
  const shown = most(last, size.runs);
  const after: After[] = [];
  const places = new Map<string, number>();
  const placeOf = (run: Checked) => {
    const came = cameAfter(state, run, work, around, size);
    const key = JSON.stringify(came);
    const place = places.get(key) ?? after.push(came) - 1;
    places.set(key, place);
    return place;
  };
  let free = size.commands;
  const list = shown.list.map((one): Run => {
    const whole = wholeRun(state, one, around, Math.max(SHORT, free));
    free -= whole.command.length + (whole.rerun?.command.length ?? 0);
    return { ...whole, after: placeOf(one.run) };
  });
  return { runs: list, more: shown.left, after, started: startedChecks(state, runs) };
}
