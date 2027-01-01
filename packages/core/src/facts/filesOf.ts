import type { ChangedFile, FileSum, Files, OtherChange, Wrote } from '@salidium/protocol';
import { listsAllIn, type UnseenChange, unseenChanges } from '../projections/unseenChanges.ts';
import { isSensitivePath } from '../redaction/sensitivePaths.ts';
import { readShell, type Script } from '../shell/readShell.ts';
import { groupOf, scratchFiles } from '../state/fileGroups.ts';
import { wentWithFolder } from '../state/filesBack.ts';
import type { Activity, FileState, RunState, UnreadChange } from '../state/runState.ts';
import { isWithinFolder } from '../verification/folders.ts';
import { isAddedUp } from './addedUp.ts';
import { cut, type Here, isAbsolute, near } from './answerText.ts';
import { onlyCalled } from './background.ts';
import {
  asRecorded,
  type Counted,
  type History,
  hasOnlyMoved,
  historyOf,
  type Listed,
  timesChanged,
} from './changes.ts';
import { type Fates, fatesOf } from './fates.ts';
import { lostSight, type Paused } from './pauses.ts';
import { onlyDrops, type PutBack, putBack } from './putBack.ts';
import { endsOf, most } from './size.ts';
import type { TellsOf } from './staged.ts';
import { isCut, NO_TURN, readable, type Told } from './told.ts';
import { pathIn, projectFolder, type Trees, treesOf } from './trees.ts';

// Changed files, their lines, commands that may have written, paths and times.

/** A known gap in recording (non-pause). `to` is null while the gap is active. */
export interface RecordingGap {
  from: string | null;
  to: string | null;
}

/** What only the daemon knows about a session. */
export interface Around extends Told, Paused {
  /** Files that other sessions changed in the same folder. */
  others?: OtherChange[];
  /** Known recording gaps outside user-requested pauses. */
  gaps?: readonly RecordingGap[];
  /** So many later sessions of this project were not compared. */
  uncompared?: number;
}

/** The limits of one answer, in entries. */
export interface Size {
  /** Checks, and characters of their commands together. */
  runs: number;
  commands: number;
  /** Entries of each list that has no limit of its own. */
  list: number;
}

export const nameOf = (path: string): string => path.split(/[\\/]/).findLast(Boolean) ?? path;

/** Where the session took place, for texts in which its folders are left out. */
export function hereOf({ cwd, repoRoot, worktree }: RunState): Here {
  const shown = cwd.replace(/^\/private(?=\/tmp(?:\/|$))/, '');
  const home = /^\/(?:Users|home)\/[^/]+/.exec(shown)?.[0];
  return {
    ...{ cwd: shown, project: nameOf(worktree?.mainRoot ?? projectFolder(repoRoot ?? shown)) },
    ...(home ? { home } : {}),
  };
}

/** Earlier first. Times are texts of one form, so they compare as such. */
export const byTime = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Whether the person, or a rule of theirs, did not let a call begin. */
export const isRefused = ({ failureCause }: Pick<Activity, 'failureCause'>): boolean =>
  failureCause === 'rejected' || failureCause === 'denied';

/** A command as far as it is recorded: from its event when it is too long for the state. */
export function commandOf({ input, callId }: Activity, { commands }: Told): string | undefined {
  if (input.kind !== 'command') return undefined;
  return input.command.endsWith('…') ? (commands?.get(callId) ?? input.command) : input.command;
}

/** What the state keeps of all that a call printed. */
export function printedText(call: Activity | undefined): string {
  const { errorExcerpt = '', result } = call ?? {};
  if (result?.kind === 'command') return result.outputExcerpt;
  return result?.kind === 'generic' ? (result.excerpt ?? '') : errorExcerpt;
}

const QUOTED = /'[^']*'|"(?:[^"\\]|\\.)*"/g;
/** A question whose answer a command puts into its own words. */
const ONLY_ASKS =
  /^\s*(?:git (?:rev-parse|diff|ls-files)|pwd|date|dirname|cat|ls|find|grep)(?=\s|$)[^;&|<>]*$/;

/** Whether a command puts into its own words what others print that may do more than to answer. */
export function runsForWords(command: string): boolean {
  // Between single quotes nothing is run.
  const text = command.replace(QUOTED, (quoted) => (quoted.startsWith("'") ? '' : quoted));
  const asked = text.replace(/\$\(([^()`$]*)\)/g, (whole, inner) =>
    ONLY_ASKS.test(inner) ? '' : whole,
  );
  return /\$\((?!\()|`/.test(asked);
}

/** So much of one step is read. */
export const STEP = 2_000;

/** Extracts the single step starting at `place` without running another judge pass. */
export function stepAt(whole: string, place: number): { text: string; more: boolean } {
  const read = whole.slice(place, place + STEP);
  let quote: "'" | '"' | undefined;
  let depth = 0;
  let joint = -1;
  for (let i = 0; i < read.length; i += 1) {
    const ch = read[i];
    if (quote) {
      if (ch === '\\' && quote === '"') i += 1;
      else if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '(' || ch === '{') depth += 1;
    else if ((ch === ')' || ch === '}') && depth > 0) depth -= 1;
    else if (depth === 0) {
      if (
        ch === ';' ||
        ch === '\n' ||
        ch === '|' ||
        (ch === '&' && read[i + 1] !== '>' && read[i - 1] !== '>')
      ) {
        joint = i;
        break;
      }
    }
  }
  const raw = (joint < 0 ? read : read.slice(0, joint)).trim();
  const stripped = raw.replace(/^(?:[\s({]|(?:do|then|else)\s)+/, '');
  let text = stripped;
  for (let n = 0; n < 9 && /[)}]$/.test(text); n += 1) {
    const open = text.endsWith(')') ? '(' : '{';
    const close = text.at(-1);
    const cleaned = text.replace(QUOTED, '""');
    const balance = [...cleaned].reduce(
      (sum, c) => sum + (c === open ? 1 : c === close ? -1 : 0),
      0,
    );
    if (balance >= 0) break;
    text = text.slice(0, -1).trimEnd();
  }
  return { text, more: joint < 0 && whole.length > place + STEP };
}

// ---- Scripts (Codex)

const isScript = ({ toolName, input }: Activity) => toolName === 'exec' && input.kind === 'other';

/** Whether Codex refused a patch that this script made, without trying it. The script printed that. */
export const refusesPatch = (call: Activity): boolean =>
  isScript(call) && /\bapply_patch verification failed\b/.test(printedText(call));

/** The scripts of Codex among some calls, by what ran in them. */
interface Scripts {
  /** Those in which other steps ran. Codex records each of these on its own. */
  withSteps: ReadonlySet<string>;
  /** Refused patches, each with its script. A hook tells of the call, and nothing of its end. */
  refused: ReadonlyMap<string, string>;
}

export function scriptsIn(calls: readonly Activity[]): Scripts {
  const [withSteps, refused] = [new Set<string>(), new Map<string, string>()];
  if (!calls.some(isScript)) return { withSteps, refused };
  const inOrder = calls.toSorted(
    (a, b) => byTime(a.startedAt, b.startedAt) || Number(isScript(b)) - Number(isScript(a)),
  );
  const running = new Map<string | undefined, Activity[]>();
  for (const call of inOrder) {
    if (call.byPerson) continue;
    const around = running.get(call.agentId) ?? [];
    running.set(call.agentId, around);
    // A script can let go and go on while another one runs.
    while ((around.at(-1)?.endedAt ?? call.startedAt) < call.startedAt) around.pop();
    const script = around.at(-1);
    if (isScript(call)) around.push(call);
    else if (script) {
      withSteps.add(script.callId);
      const isOpen = call.input.kind === 'fileEdit' && call.seqCompleted === undefined;
      if (isOpen && refusesPatch(script)) refused.set(call.callId, script.callId);
    }
  }
  return { withSteps, refused };
}

/**
 * The scripts that are no step beside those that ran in them. One without such a step stays, because
 * something may have happened in it, and so does one that alone tells of a refused patch.
 */
export function scriptsBesideSteps(calls: readonly Activity[]): ReadonlySet<string> {
  const { withSteps, refused } = scriptsIn(calls);
  const told = new Set(refused.values());
  const isBeside = (call: Activity) =>
    withSteps.has(call.callId) && (told.has(call.callId) || !refusesPatch(call));
  return new Set(calls.filter(isBeside).map(({ callId }) => callId));
}

// ---- Files

/** What a session changed, for sure and perhaps. */
export interface Work extends History {
  /** Files of the project, in the order in which they changed first. */
  sure: FileState[];
  /** Made and removed here, so nothing of them is left. The requests that did it have to say so. */
  passing: FileState[];
  /** Of these only the words of a command tell. */
  perhaps: FileState[];
  /**
   * Those of them that stand among the changed files. Where the record of a command lists what it
   * changed, one that it does not list stands at that step alone.
   */
  named: FileState[];
  /** These changed while another command or session worked here too. */
  shared: FileState[];
  /** Changed files at a later command that lists them, of which another session may be the cause. */
  sharedAgain: FileState[];
  /** The paths of all that this session changed, or of which that is not sure. */
  own: Set<string>;
  /** Outside of the folder of these files, as in `Files`. */
  beyond: NonNullable<Files['outside']>;
  /** That folder, when it is another one of the project than the session took place in. */
  folder: string | undefined;
  /** Commands and tools that may have written more, as the page names them. With a path: that file. */
  unread: Array<
    Pick<UnreadChange, 'what' | 'callId' | 'path' | 'place' | 'at' | 'seq'> & { tool?: true }
  >;
  /** All calls that may have changed files of which nothing tells. */
  unseen: UnseenChange[];
  /** The requests in which one of them ran that names no file. */
  unreadIn: Set<string>;
  /** Of these commands no word names a file that they may have changed, moved or brought back. */
  silent: Array<Work['unread'][number] & { path: string }>;
  /** By the path of a file: the commands that name or list it, and of which nobody knows more. */
  naming: Map<string, string[]>;
  /** Whether the record of a command lists all files that it changed. */
  lists: (callId: string) => boolean;
  fates: Fates;
}

/** So many characters of what a command was given. */
const GIVEN = 80;

/**
 * How a command that may have written is named. Its script or its target says enough. A program alone,
 * as `cp`, says nothing, so its step stands there as it was typed. Where core has no name for it and
 * says "a script", the command does, from the place on where it may write.
 */
function writerOf(
  state: RunState,
  { what, callId, place }: Pick<UnreadChange, 'what' | 'callId' | 'place'>,
  told: Told,
): string {
  const call = state.activities[callId];
  const typed = (call && commandOf(call, told)) || '';
  const inLine = (text: string) => readable(text).replace(/\s+/g, ' ');
  const from = Math.max(0, place);
  if (what.startsWith('a '))
    return cut(inLine(typed.slice(from, from + STEP) || typed || what), GIVEN);
  if (/[./]/.test(what)) return what;
  const { text, more } = stepAt(typed, from);
  // Without a known place it is that step only when there is no other.
  if (!text.includes(what.split(' ')[0] ?? what) || (place < 0 && text !== typed.trim()))
    return what;
  const step = near(inLine(text), hereOf(state));
  if (more || step.length <= GIVEN + 4) return cut(step, GIVEN);
  const [start, end] = endsOf(step, GIVEN, GIVEN / 2);
  return `${start.trimEnd()} … ${end.trimStart()}`;
}

/** Where the programs keep their own files. Copies of projects lie there too. */
const PROGRAMS: ReadonlyArray<[program: string, of: RegExp]> = [
  [
    'claude-code',
    /\/\.claude\/(?:plans|projects|todos)\/|^(?:\/(?:Users|home)\/[^/]+|\/root|~)\/\.claude(?:\.json$|\/(?!worktrees\/))/,
  ],
  [
    'codex',
    /\/\.codex\/(?:memories|sessions)\/|^(?:\/(?:Users|home)\/[^/]+|\/root|~)\/\.codex\/(?!worktrees\/)/,
  ],
];
const programOf = ({ path }: FileState) => PROGRAMS.find(([, of]) => of.test(path))?.[0];

/** So many other working trees are named. */
const TREES = 3;

/** What changed outside of the folder that the page tells of. */
function beyondOf(
  all: readonly FileState[],
  scratch: ReadonlySet<string>,
  { otherOf }: Trees,
): Work['beyond'] {
  const inTree = new Map(
    all.flatMap((file) => {
      const root = scratch.has(file.path) ? undefined : otherOf(file.path);
      return root ? [[file, nameOf(root)]] : [];
    }),
  );
  const files = all.filter((file) => inTree.has(file) || (!file.inferred && !otherOf(file.path)));
  // That a command may have left a log or a note of the agent there nobody has to know.
  const maybe = all.filter((file) => file.inferred && !inTree.has(file) && !scratch.has(file.path));
  const own = PROGRAMS.flatMap(([program]) => {
    const n = files.filter((file) => programOf(file) === program).length;
    return n ? [{ program, files: n }] : [];
  });
  const perhaps = [...inTree.keys()].filter((file) => file.inferred).length;
  const { list: names, left } = most([...new Set(inTree.values())], TREES);
  return {
    files: files.length,
    scratch: files.filter((file) => scratch.has(file.path) && !programOf(file) && !inTree.has(file))
      .length,
    ...(own.length ? { own } : {}),
    ...(inTree.size
      ? { trees: { files: inTree.size - perhaps, perhaps, names, ...(left ? { more: left } : {}) } }
      : {}),
    ...(maybe.length ? { perhaps: maybe.length } : {}),
    paths: [...files, ...maybe].map((file) => file.path.replace(/^\/private(?=\/tmp(?:\/|$))/, '')),
  };
}

/** What stands between the names in a command. */
const NO_NAME = /[\s'"`=:;,|&()<>/\\]+/;

/** A command as the record has it, for what reads the words of Git. */
export const tellsOf =
  (state: RunState, told: Told): TellsOf =>
  (callId) => {
    const call = state.activities[callId];
    const command = call && commandOf(call, told);
    return command === undefined ? undefined : { command, output: printedText(call) };
  };

/** Checks whether `place` sits in an `||` fallback behind a passing check in the same command. */
function isInFallbackOfPass(
  script: Script,
  passedPlaces: ReadonlySet<number>,
  targetPlace: number,
): boolean {
  let skipping = false;
  const checkMatches = (node: Script['items'][number]['node']): boolean => {
    if (node.not) return false;
    if (passedPlaces.has(node.place)) return true;
    if (node.kind === 'pipe')
      return node.parts.some((part) => part.items.some((it) => checkMatches(it.node)));
    return false;
  };
  for (let i = 0; i < script.items.length; i += 1) {
    const item = script.items[i];
    if (!item) continue;
    const { node, joint } = item;
    const nextPlace = script.items[i + 1]?.node.place ?? Number.POSITIVE_INFINITY;
    if (skipping && targetPlace >= node.place && targetPlace < nextPlace) {
      return true;
    }
    if (!skipping && targetPlace >= node.place && targetPlace < nextPlace) {
      for (const part of node.parts) {
        if (isInFallbackOfPass(part, passedPlaces, targetPlace)) return true;
      }
    }
    const matched = checkMatches(node);
    if (joint === '||') {
      skipping = skipping || matched;
    } else if (joint === '&&') {
      // Keep skipping across `&&` only when already inside a skipped `||` branch.
    } else {
      skipping = false;
    }
  }
  return false;
}

/**
 * Whether a step of a command did not run, because it stands behind `||` and what is before that is
 * a check that passed.
 */
function wasSkipped(
  state: RunState,
  { callId, place }: Pick<UnreadChange, 'callId' | 'place'>,
  told: Told,
): boolean {
  const call = state.activities[callId];
  const whole = call && commandOf(call, told);
  if (whole === undefined || isCut(whole)) return false;
  const passed = new Set(
    state.verifications
      .filter((is) => is.callId === callId && is.outcome === 'pass' && (is.place ?? 0) <= place)
      .map((is) => is.place ?? 0),
  );
  if (!passed.size) return false;
  const tree = readShell(whole);
  if (tree.damaged) return false;
  return isInFallbackOfPass(tree, passed, place);
}

export function workOf(state: RunState, told: Told & Paused): Work {
  const scratch = scratchFiles(state);
  const trees = treesOf(state);
  const { root } = trees;
  const isInside = ({ path }: FileState) =>
    !root || isWithinFolder(root, path) || !isAbsolute(path);
  const all = Object.values(state.files).sort((a, b) => byTime(a.firstChangedAt, b.firstChangedAt));
  const kept = all.filter((file) => isInside(file) && !scratch.has(file.path));
  // One that went with its folder is not deleted, though nobody knows where it is.
  const sure = kept
    .filter((file) => !file.inferred)
    .map((file) => {
      if (!wentWithFolder(state, file)) return file;
      const { gone: _, ...rest } = file;
      return rest;
    });
  const { activities, unreadChanges: open = [] } = state;
  const wordsOf = (callId: string) => {
    const call = activities[callId];
    return (call && commandOf(call, told)) ?? '…';
  };
  /** What was cut off can have its name. */
  const isNamed = (callId: string, path: string) =>
    isCut(wordsOf(callId)) || wordsOf(callId).includes(nameOf(path));
  const unread = open
    .filter((one) => !wasSkipped(state, one, told))
    .map((one) => ({ ...one, what: writerOf(state, one, told) }));
  const known = new Set(open.map(({ callId }) => callId));
  // That no code changed is said of all that ran, so there each command counts that may write.
  const noCode = sure.every((file) => kindOf(state, file) === 'text');
  const scripts = scriptsIn(Object.values(state.activities)).withSteps;
  const asked = new Set([state.waiting, ...(state.waits ?? [])].map((wait) => wait?.callId));
  const unseen = unseenChanges(state).filter(({ callId }) => {
    // It did not run without the answer, which can have come only in a pause of the recording.
    const isAsked =
      asked.has(callId) && !lostSight(activities[callId]?.startedAt ?? '', told).paused;
    return !isAsked && !scripts.has(callId);
  });
  const mayHaveWritten = unseen.flatMap(({ what, callId, tool }) => {
    const call = activities[callId];
    if (!call || known.has(callId)) return [];
    // Only its end puts a command among the unread ones, so one that began and has none counts here.
    const goesOn = call.seqCompleted === undefined && !onlyCalled(call, told).called;
    if (!tool && !noCode && !goesOn) return [];
    const [at, seq] = [call.endedAt ?? call.startedAt, call.seqCompleted ?? call.seqCalled];
    // At which place it stands is not known.
    const name = writerOf(state, { what, callId, place: -1 }, told);
    return [{ what: name, callId, at, seq, place: 0, ...(tool ? { tool } : {}) }];
  });
  let words: Set<string> | undefined;
  /** Git may have brought back a file of a folder that was moved, and no command names that file. */
  const isOld = ({ path, lastCallId }: FileState) => {
    const command = wordsOf(lastCallId);
    const names = pathIn(state, path).split('/');
    if (isNamed(lastCallId, path) || /[*?$`]/.test(command)) return false;
    if (names.some((name) => command.includes(name))) return false;
    words ??= new Set(Object.keys(state.activities).flatMap((id) => wordsOf(id).split(NO_NAME)));
    return !words.has(nameOf(path));
  };
  const perhaps = kept.filter((file) => file.inferred && !file.shared && !isOld(file));
  const itsLast = ({
    path,
    lastCallId,
    lastChangedAt,
    lastChangeSeq,
    lastChangePlace,
  }: FileState) => {
    const one = { callId: lastCallId, path, place: lastChangePlace ?? 0 };
    const what = writerOf(state, { ...one, what: 'a command' }, told);
    return { ...one, what, at: lastChangedAt, seq: lastChangeSeq };
  };
  const history = historyOf(state);
  const byGit = (files: readonly FileState[]) =>
    putBack(state, files, unread, tellsOf(state, told));
  const fates = fatesOf(state, sure, byGit);
  const counted = (file: FileState) => {
    const list = history.changes.get(pathIn(state, file.path)) ?? [];
    const recorded = asRecorded(state, file, list, fates.takers(file));
    // A command that names it too may have changed more of its lines, but not the one that may have
    // put it back.
    const by = fates.back.get(file.path)?.step;
    const isMore = naming.get(pathIn(state, file.path))?.some((callId) => callId !== by);
    return isMore ? { ...recorded, linesUnknown: true as const } : recorded;
  };
  const passing = all.filter((file) => {
    const { gone, ...before } = file;
    const isGone = file.made && gone && !file.inferred && isInside(file);
    return isGone && groupOf(state, before) !== 'scratch';
  });
  const isBack = byGit(passing);
  const naming = new Map<string, string[]>();
  const names = (callId: string, path: string) => {
    const by = naming.get(pathIn(state, path)) ?? [];
    naming.set(pathIn(state, path), by);
    by.push(callId);
  };
  const mine = new Map(sure.map((file) => [pathIn(state, file.path), file]));
  const sharedAgain = new Map<string, FileState>();
  for (const { callId, besides = [], endedAt, seqCompleted } of Object.values(state.activities))
    for (const path of besides) {
      names(callId, path);
      const file = mine.get(pathIn(state, path));
      if (!file || !endedAt || endedAt < file.lastChangedAt) continue;
      const { lastChangePlace: _, ...rest } = file;
      const last = { lastCallId: callId, lastChangedAt: endedAt, lastChangeSeq: seqCompleted ?? 0 };
      sharedAgain.set(file.path, { ...rest, ...last });
    }
  const seqOf = (callId = '') => activities[callId]?.seqCompleted ?? 0;
  const commits = (state.git.made ?? state.git.commits).map(({ callId }) => seqOf(callId));
  /** Git found the file as a commit has it, so a command that puts it back left it as it was. */
  const isHeld = (one: (typeof unread)[number], path: string) => {
    const its = history.changes.get(pathIn(state, path)) ?? [];
    const before = its.map(({ callId }) => seqOf(callId));
    const last = Math.max(0, ...before.filter((seq) => seq < one.seq));
    const isCommitted = commits.some((seq) => seq >= last && seq <= one.seq);
    return (!last || isCommitted) && onlyDrops(state, one, tellsOf(state, told));
  };
  const listsAll = listsAllIn(state);
  /** Whether a command that names a file and does not list it left it as it was. */
  const lists = (callId: string) => listsAll(state.activities[callId]);
  for (const one of unread) {
    const { path, callId } = one;
    if (path === undefined || lists(callId) || !isNamed(callId, path)) continue;
    if (!isHeld(one, path)) names(callId, path);
  }
  const mayWrite: Work['unread'] = [...unread, ...mayHaveWritten];
  return {
    sure: sure.map(counted),
    passing: passing.filter(({ path }) => !isBack.has(path)).map(counted),
    own: new Set(kept.map((file) => pathIn(state, file.path))),
    perhaps,
    named: perhaps.filter(({ lastCallId }) => !lists(lastCallId)),
    shared: kept.filter((file) => file.shared),
    sharedAgain: [...sharedAgain.values()],
    beyond: beyondOf(
      all.filter((file) => !isInside(file)),
      scratch,
      trees,
    ),
    folder: trees.isOther ? root : undefined,
    unread: mayWrite,
    unseen,
    unreadIn: new Set(
      mayWrite.flatMap(({ path, callId }) =>
        path ? [] : [state.activities[callId]?.turnId ?? NO_TURN],
      ),
    ),
    silent: [...unread, ...perhaps.map(itsLast)].flatMap(({ path, ...one }) =>
      path && !isNamed(one.callId, path) ? [{ ...one, path }] : [],
    ),
    naming,
    lists,
    fates,
    ...history,
  };
}

type Fated = Counted & { made?: boolean; gone?: boolean; back?: PutBack | undefined };
/** With a file that may be gone all its lines may be. */
const isFloor = (file: Fated) =>
  Boolean(file.linesUnknown || file.linesRemovedUnknown || file.back?.mayGo);
/** Of a file that is new here the lines count as it stands now, of others those of each change. */
export const linesOf = (file: Fated) => ({
  ...(file.made && !file.gone && !isFloor(file)
    ? { added: Math.max(0, file.linesAdded - file.linesRemoved), removed: 0 }
    : { added: file.linesAdded, removed: file.linesRemoved }),
  ...(isFloor(file) ? { least: true as const } : {}),
});

export function sumOf(
  files: ReadonlyArray<{
    made?: boolean;
    gone?: boolean;
    back?: PutBack | undefined;
    added: number;
    removed: number;
    least?: true;
    changes: number;
  }>,
  perhaps: number,
): FileSum {
  const mayGo = files.filter((one) => one.back?.mayGo).length;
  const back = files.filter((one) => one.back).length - mayGo;
  const lost = files.filter((one) => one.back?.lost).length - mayGo;
  return {
    files: files.length,
    made: files.filter((one) => one.made && !one.gone).length,
    gone: files.filter((one) => one.gone || one.back?.gone).length,
    ...(back ? { back } : {}),
    ...(lost ? { lost } : {}),
    ...(mayGo ? { mayGo } : {}),
    perhaps,
    added: files.reduce((sum, one) => sum + one.added, 0),
    removed: files.reduce((sum, one) => sum + one.removed, 0),
    ...(files.some((one) => one.least) ? { least: true as const } : {}),
    ...(files.some(isAddedUp) ? { changes: files.reduce((sum, one) => sum + one.changes, 0) } : {}),
  };
}

export const kindOf = (state: RunState, file: FileState) =>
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

/** What a file says of the run after which it changed. */
export type Late = Pick<ChangedFile, 'late' | 'lateAgain' | 'lateApart' | 'lateWhere' | 'lateRuns'>;

export function changedFile(
  state: RunState,
  file: FileState,
  work: Pick<Work, 'changes' | 'from' | 'fates'>,
  late?: Late,
): ChangedFile {
  const call = state.activities[file.lastCallId];
  const raw = call?.eventIds.at(-1);
  const path = pathIn(state, file.path);
  const changes = work.changes.get(path) ?? [];
  // A new file has no earlier place, and one that another file replaced did not come from there.
  const from = file.kinds.includes('move') && !file.made ? work.from.get(path) : undefined;
  const back = work.fates.back.get(file.path);
  const isSecret = isSensitivePath(file.path);
  const lines = isSecret ? {} : lastLines(file, changes);
  const isMade = file.made && !file.gone;
  // The agent wrote it itself. What a command makes need not stand in the record of that command.
  const isWritten = call?.input.kind === 'fileWrite' || call?.input.kind === 'fileEdit';
  return {
    path,
    at: file.lastChangedAt,
    kind: kindOf(state, file),
    step: file.lastCallId,
    ...(raw ? { raw } : {}),
    ...(isMade ? { made: true } : {}),
    ...(file.gone || back?.gone ? { gone: true } : {}),
    ...(back ? { back: back.step } : {}),
    ...(back?.lost ? { lost: true } : {}),
    ...(back?.mayGo ? { mayGo: true } : {}),
    ...(from ? { from } : {}),
    ...linesOf({ ...file, back }),
    changes: timesChanged(changes, file.changeCount),
    ...late,
    ...(file.userModifiedBefore ? { yours: true } : {}),
    ...(isSecret ? { withheld: true } : {}),
    ...(isMade && isWritten && raw && !isSecret && !lines.hunks ? { inRecord: true } : {}),
    ...lines,
  };
}

/** Commands and tools that may have written files that nobody listed, each once. */
export function writers(list: Work['unread']): Wrote[] {
  const out = new Map<string, Wrote>();
  for (const { what, callId, path, tool } of list) {
    if (path !== undefined) continue;
    const times = (out.get(what)?.times ?? 0) + 1;
    out.set(what, { what, times, step: callId, ...(tool ? { tool } : {}) });
  }
  return [...out.values()];
}
