import { groupOf, scratchFiles } from '../state/fileGroups.ts';
import type { FileState, RunState, Verification } from '../state/runState.ts';
import {
  canChangeOpenFailures,
  compareRuns,
  contradictingRun,
  coveringRun,
  coversFile,
  isFullCodePass,
  newestRun,
  openFailures,
} from './judgeRuns.ts';

export interface SessionJudgment {
  /** Checks that still fail, newest first. */
  failures: Verification[];
  /** Changed files with the run that covers their last edit and that no later one contradicts. */
  covered: Map<string, Verification>;
  /** Files whose check passed and that failed when it was looked at again, with the failing run. */
  refuted: ReadonlyMap<string, Verification>;
  /** Changed files no full check vouches for. */
  uncovered: FileState[];
  /**
   * Shown, and no check has to cover them: files that only words name beside recorded ones, and
   * documents that changed after the checks.
   */
  aside: ReadonlySet<string>;
  /** Those of them that are documents, the newest change first. */
  documents: readonly FileState[];
  /** What the work leaves behind. In no other list here, and not counted. */
  scratch: ReadonlySet<string>;
  /** The newest full pass of a kind that covers code, whether or not it still covers anything. */
  lastPass?: Verification;
  /** The newest pass of a part, when it is newer than any full pass. */
  subsetPass?: Verification;
  /** The newest run whose result was not seen, when nothing newer passed or failed. */
  unseen?: Verification;
}

/**
 * What is remembered of a session between two looks. A session is judged after almost every event,
 * and helpers go on for thousands of them after a turn has ended. So a new run is held against the
 * files once, and a file against the older runs only when it changed itself.
 */
interface Kept {
  /** The list the runs were read from, and how many of them. Runs join at its end. */
  list: readonly Verification[];
  runs: Verification[];
  /** Full passes of code, newest first. */
  passes: Verification[];
  /** The newest run of a kind that is not about looks, and the newest pass of a part. */
  newest: Verification | undefined;
  subset: Verification | undefined;
  /** Undefined after a change, until somebody asks. */
  failures: Verification[] | undefined;
  /** What the files were not held against yet. */
  added: Verification[];
  removed: Set<Verification>;
  cwd: string;
  files: Map<string, KeptFile>;
  /** The failures the files were held against. */
  against: readonly Verification[] | undefined;
  /** The last answer, until a run or a file changes. */
  judgment: SessionJudgment | undefined;
}

interface KeptFile {
  /** The object itself: two files that change places can agree in everything else. */
  file: FileState;
  path: string;
  /** What decides whether it counts, beside its name. */
  made: true | undefined;
  meant: true | undefined;
  gone: true | undefined;
  printed: true | undefined;
  shared: true | undefined;
  inferred: boolean;
  at: string;
  seq: number | undefined;
  callId: string | undefined;
  place: number | undefined;
  run: Verification | undefined;
  /** The failure that takes the mark of `run` away. */
  refuted: Verification | undefined;
}

const kept = new WeakMap<RunState, Kept>();

/** Brings what is known of the runs up to date. A run is replaced or taken out, never rewritten. */
function takeInRuns(state: RunState): Kept {
  const { verifications } = state;
  let known = kept.get(state);
  if (!known) {
    known = {
      list: [],
      runs: [],
      passes: [],
      newest: undefined,
      subset: undefined,
      failures: undefined,
      added: [],
      removed: new Set(),
      cwd: state.cwd,
      files: new Map(),
      against: undefined,
      judgment: undefined,
    };
    kept.set(state, known);
  }
  const { runs } = known;
  if (
    known.list === verifications &&
    runs.length <= verifications.length &&
    runs.at(-1) === verifications[runs.length - 1]
  )
    addRuns(known, verifications.slice(runs.length));
  else replaceRuns(known, verifications);
  known.list = verifications;
  return known;
}

function replaceRuns(known: Kept, now: readonly Verification[]): void {
  const removed = new Set<Verification>();
  const stay: Verification[] = [];
  for (const run of known.runs) {
    if (now[stay.length] === run) stay.push(run);
    else removed.add(run);
  }
  const added = now.slice(stay.length);
  if (removed.size > 0) {
    known.judgment = undefined;
    known.runs = stay;
    known.passes = known.passes.filter((run) => !removed.has(run));
    known.added = known.added.filter((run) => !removed.has(run));
    for (const run of removed) known.removed.add(run);
    const codeRuns = stay.filter(isAboutCode);
    known.newest = newestRun(codeRuns);
    known.subset = newestRun(codeRuns.filter(isPassOfPart));
    known.failures = undefined;
  }
  addRuns(known, added);
}

function addRuns(known: Kept, added: readonly Verification[]): void {
  if (added.length === 0) return;
  known.judgment = undefined;
  for (const run of added) {
    known.runs.push(run);
    if (isFullCodePass(run)) {
      const older = known.passes.findIndex((pass) => compareRuns(pass, run) < 0);
      known.passes.splice(older < 0 ? known.passes.length : older, 0, run);
      known.added.push(run);
    }
    if (!isAboutCode(run)) continue;
    known.newest = newestRun(known.newest ? [known.newest, run] : [run]);
    if (isPassOfPart(run)) known.subset = newestRun(known.subset ? [known.subset, run] : [run]);
  }
  if (known.failures && canChangeOpenFailures(known.failures, added)) known.failures = undefined;
}

const isAboutCode = (run: Verification) => run.method !== 'design';
const isPassOfPart = (run: Verification) => run.outcome === 'pass' && run.scope === 'partial';

/** The checks of a session that still fail, newest first. */
export function sessionFailures(state: RunState): Verification[] {
  const known = takeInRuns(state);
  known.failures ??= openFailures(known.runs);
  return known.failures;
}

/** What the checks of a session show, for everything that states a verdict. */
export function judgeSession(state: RunState): SessionJudgment {
  const failures = sessionFailures(state);
  const known = takeInRuns(state);
  const base = state.cwd || undefined;
  const files = Object.values(state.files);
  if (known.judgment && known.cwd === state.cwd && areSame(known.files, files))
    return known.judgment;
  const before = known.cwd === state.cwd ? known.files : new Map<string, KeptFile>();
  const now = new Map<string, KeptFile>();
  const scratch = scratchFiles(state);
  const isDocument = (file: FileState) => groupOf(state, file) === 'document';
  const recorded = files.some(
    (file) => !file.inferred && !scratch.has(file.path) && !isDocument(file),
  );
  const covered = new Map<string, Verification>();
  const uncovered: FileState[] = [];
  const refuted = new Map<string, Verification>();
  const sameFailures = known.against === failures;
  const aside = new Set<string>();
  const documents: FileState[] = [];
  for (const file of files) {
    let entry = before.get(file.path);
    const lastRun = entry?.run;
    if (entry && isSameChange(entry, file) && !(entry.run && known.removed.has(entry.run))) {
      for (const run of known.added) if (coversBetter(run, entry.run, file, base)) entry.run = run;
    } else
      entry = {
        file,
        path: file.path,
        made: file.made,
        meant: file.meant,
        inferred: Boolean(file.inferred),
        at: file.lastChangedAt,
        seq: file.lastChangeSeq,
        callId: file.lastCallId,
        place: file.lastChangePlace,
        gone: file.gone,
        printed: file.printed,
        shared: file.shared,
        run: coveringRun(known.passes, file, base),
        refuted: undefined,
      };
    if (!sameFailures || entry !== before.get(file.path) || entry.run !== lastRun)
      entry.refuted = entry.run && contradictingRun(failures, entry.run, file, base);
    now.set(file.path, entry);
    if (scratch.has(file.path)) continue;
    if (recorded && file.inferred) aside.add(file.path);
    if (!(entry.run && !entry.refuted) && isDocument(file)) {
      aside.add(file.path);
      documents.push(file);
      continue;
    }
    if (entry.run && entry.refuted) refuted.set(file.path, entry.refuted);
    if (entry.run && !entry.refuted) covered.set(file.path, entry.run);
    else if (!aside.has(file.path)) uncovered.push(file);
  }
  known.files = now;
  known.cwd = state.cwd;
  known.against = failures;
  known.added = [];
  known.removed.clear();
  const [lastPass] = known.passes;
  const { subset, newest } = known;
  known.judgment = {
    failures,
    covered,
    refuted,
    uncovered,
    aside,
    documents: documents.sort((a, b) => b.lastChangeSeq - a.lastChangeSeq),
    scratch,
    ...(lastPass ? { lastPass } : {}),
    ...(subset && (!lastPass || subset.at > lastPass.at) ? { subsetPass: subset } : {}),
    ...(newest?.outcome === 'unknown' ? { unseen: newest } : {}),
  };
  return known.judgment;
}

/** Whether these are the files of the last look, unchanged and in the same order. */
function areSame(before: ReadonlyMap<string, KeptFile>, files: readonly FileState[]): boolean {
  if (before.size !== files.length) return false;
  let index = 0;
  for (const entry of before.values()) {
    const file = files[index++];
    if (!file || entry.path !== file.path || !isSameChange(entry, file)) return false;
  }
  return true;
}

function isSameChange(entry: KeptFile, file: FileState): boolean {
  return (
    entry.file === file &&
    entry.made === file.made &&
    entry.meant === file.meant &&
    entry.inferred === Boolean(file.inferred) &&
    entry.seq === file.lastChangeSeq &&
    entry.at === file.lastChangedAt &&
    entry.callId === file.lastCallId &&
    entry.gone === file.gone &&
    entry.printed === file.printed &&
    entry.shared === file.shared &&
    entry.place === file.lastChangePlace
  );
}

/** Whether a new run takes the place of `known` in what `coveringRun` answers. */
function coversBetter(
  run: Verification,
  known: Verification | undefined,
  file: FileState,
  base: string | undefined,
): boolean {
  if (run.at < file.lastChangedAt) return false;
  if (known) {
    const isTest = run.method === 'test';
    if (isTest !== (known.method === 'test') ? !isTest : compareRuns(run, known) <= 0) return false;
  }
  return coversFile(run, file, base);
}
