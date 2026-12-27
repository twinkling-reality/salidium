import { groupOf, isTestFile, scratchFiles } from '../state/fileGroups.ts';
import type { FileState, Issue, RunState, Verification } from '../state/runState.ts';
import { isWithinFolder, pathBelow } from './folders.ts';
import {
  beganAfter,
  closes,
  compareRuns,
  contradictingRun,
  coveringRun,
  coversFile,
  Failures,
  insert,
  isFailure,
  isFullCodePass,
  mayHaveFailed,
  ofTheFiles,
  standsApart,
  suspects,
  wasUnheard,
} from './judgeRuns.ts';

export interface SessionJudgment {
  /** Checks that still fail, newest first. */
  failures: Verification[];
  /** Changed files with the run that covers their last edit and that no later one contradicts. */
  covered: Map<string, Verification>;
  /** Files whose check passed and that failed when it was looked at again, with the failing run. */
  refuted: ReadonlyMap<string, Verification>;
  /** Files whose check passed, with a later run of it that may have failed: nobody knows whether. */
  doubted: ReadonlyMap<string, Verification>;
  /** Changed files no full check vouches for. */
  uncovered: FileState[];
  /**
   * Those of them that are test files and gone. Nothing shows any more what they tested, so a check
   * that passes without them does not cover them.
   */
  lostTests: readonly FileState[];
  /**
   * Shown, and no check has to cover them: files that only words name beside recorded ones, but for
   * a test that went, and documents that changed after the checks.
   */
  aside: ReadonlySet<string>;
  /** Those of them that are documents, the newest change first. */
  documents: readonly FileState[];
  /** What the work leaves behind. In no other list here, and not counted. */
  scratch: ReadonlySet<string>;
  /**
   * The newest check that saw a covered file as it is and whose command failed, while nobody knows
   * whether it did itself. What passed did pass, and all of it is not in order.
   */
  unsettled?: Verification;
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
  /** The issues of failures that no pass has answered yet, by the id of the run. */
  unanswered: Map<string, Issue[]>;
  /**
   * Those ids that the next recorded pass is held against, with the run that has the id now, if any
   * has. For all others `failures` tells the pass that answers them.
   */
  asked: Map<string, Verification | undefined>;
  /** Full passes of code, newest first. */
  passes: Verification[];
  /** The runs that are not about looks, and of them the passes of a part, the oldest first. */
  inOrder: Verification[];
  passedParts: Verification[];
  failures: Failures<Verification>;
  /** Those that may have failed or that nobody heard, the oldest first. */
  inDoubt: Verification[];
  /** Those of them that no pass has answered. */
  unclear: Verification[];
  unclearSet: Set<Verification>;
  /** Indexed by suspect method and check name so incoming passes skip unrelated doubts. */
  unclearByMethod: Map<string, Verification[]>;
  unclearByCheck: Map<string, Verification[]>;
  unclearMayFail: number;
  /** Every check that one of these may be about, the newest first, until one comes or goes. */
  doubts: readonly Verification[] | undefined;
  /** What the files were not held against yet. */
  added: Verification[];
  removed: Set<Verification>;
  cwd: string;
  files: Map<string, KeptFile>;
  /** The failures and the doubts the files were held against. */
  against: ReadonlyArray<readonly Verification[]>;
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
  testLost: FileState['testLost'];
  printed: true | undefined;
  shared: true | undefined;
  inferred: boolean;
  at: string;
  seq: number | undefined;
  callId: string | undefined;
  place: number | undefined;
  run: Verification | undefined;
  /** The failure that takes the mark of `run` away, or the run that may have failed. */
  refuted: Verification | undefined;
  doubted: Verification | undefined;
}

const kept = new WeakMap<RunState, Kept>();

/** Brings what is known of the runs up to date. A run is replaced or taken out, never rewritten. */
export function takeInRuns(state: RunState): Kept {
  const { verifications } = state;
  let known = kept.get(state);
  const isNew = !known;
  if (!known) {
    known = {
      list: [],
      runs: [],
      unanswered: new Map(),
      asked: new Map(),
      passes: [],
      inOrder: [],
      passedParts: [],
      failures: new Failures(),
      inDoubt: [],
      unclear: [],
      unclearSet: new Set(),
      unclearByMethod: new Map(),
      unclearByCheck: new Map(),
      unclearMayFail: 0,
      doubts: [],
      added: [],
      removed: new Set(),
      cwd: state.cwd,
      files: new Map(),
      against: [],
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
  if (isNew) readIssues(known, state.issues);
  return known;
}

function replaceRuns(known: Kept, now: readonly Verification[]): void {
  const { runs } = known;
  // A better record mostly comes soon after the first, so long lists differ only near their end.
  let same = 0;
  while (same < runs.length && runs[same] === now[same]) same += 1;
  for (const run of runs.splice(same)) {
    if (now[runs.length] === run) {
      runs.push(run);
      continue;
    }
    known.judgment = undefined;
    known.removed.add(run);
    known.failures.remove(run);
    if (known.unanswered.has(run.id)) known.asked.set(run.id, undefined);
    const { passes, inOrder, passedParts, added } = known;
    for (const list of [passes, inOrder, passedParts, known.inDoubt, added]) {
      const at = list.lastIndexOf(run);
      if (at >= 0) list.splice(at, 1);
    }
    dropDoubt(known, run);
    askDoubtsRemoved(known, run);
  }
  addRuns(known, now.slice(runs.length));
}

function addRuns(known: Kept, added: readonly Verification[]): void {
  if (added.length === 0) return;
  known.judgment = undefined;
  // A pass can stand in the list without being recorded now, so what it answers is only asked about.
  for (const run of known.failures.add(added))
    if (known.unanswered.has(run.id)) known.asked.set(run.id, run);
  for (const run of added) known.runs.push(run);
  for (const run of added) askDoubtsAdded(known, run);
  for (const run of ofTheFiles(added)) {
    if (known.asked.has(run.id)) askAbout(known, run.id, run);
    if (isFullCodePass(run)) {
      const older = known.passes.findIndex((pass) => compareRuns(pass, run) < 0);
      known.passes.splice(older < 0 ? known.passes.length : older, 0, run);
      known.added.push(run);
    }
    if (run.method === 'design') continue;
    insert(known.inOrder, run, compareRuns);
    if (run.outcome === 'pass' && run.scope === 'partial')
      insert(known.passedParts, run, compareRuns);
    if (!mayHaveFailed(run) && !wasUnheard(run)) continue;
    insert(known.inDoubt, run, compareRuns);
    if (known.failures.isAnswered(run)) continue;
    addDoubt(known, run);
  }
}

function addBucket(map: Map<string, Verification[]>, key: string | undefined, run: Verification) {
  if (key === undefined) return;
  const list = map.get(key);
  if (list) list.push(run);
  else map.set(key, [run]);
}

function dropBucket(map: Map<string, Verification[]>, key: string | undefined, run: Verification) {
  if (key === undefined) return;
  const list = map.get(key);
  if (!list) return;
  const at = list.lastIndexOf(run);
  if (at >= 0) list.splice(at, 1);
  if (list.length === 0) map.delete(key);
}

function addDoubt(known: Kept, run: Verification, reopened = false): void {
  if (known.unclearSet.has(run)) return;
  known.unclearSet.add(run);
  insert(
    known.unclear,
    run,
    reopened ? (a, b) => known.inDoubt.indexOf(a) - known.inDoubt.indexOf(b) : compareRuns,
  );
  if (mayHaveFailed(run)) known.unclearMayFail += 1;
  const methods = new Set<string>();
  const checks = new Set<string | undefined>();
  for (const one of suspects(run)) {
    methods.add(one.method);
    checks.add(one.check ?? one.command);
  }
  for (const method of methods) addBucket(known.unclearByMethod, method, run);
  for (const check of checks) addBucket(known.unclearByCheck, check, run);
  known.doubts = undefined;
}

function dropDoubt(known: Kept, run: Verification): void {
  if (!known.unclearSet.delete(run)) return;
  const at = known.unclear.lastIndexOf(run);
  if (at >= 0) known.unclear.splice(at, 1);
  if (mayHaveFailed(run)) known.unclearMayFail -= 1;
  const methods = new Set<string>();
  const checks = new Set<string | undefined>();
  for (const one of suspects(run)) {
    methods.add(one.method);
    checks.add(one.check ?? one.command);
  }
  for (const method of methods) dropBucket(known.unclearByMethod, method, run);
  for (const check of checks) dropBucket(known.unclearByCheck, check, run);
  known.doubts = undefined;
}

/** A new pass only ever needs to check unanswered doubts of the same method or check name. */
function askDoubtsAdded(known: Kept, pass: Verification): void {
  if (pass.outcome !== 'pass') return;
  const byMethod = known.unclearByMethod.get(pass.method);
  const byCheck = known.unclearByCheck.get(pass.check ?? pass.command);
  if (!byMethod?.length && !byCheck?.length) return;
  const seen = new Set<Verification>();
  for (const list of [byMethod, byCheck]) {
    if (!list) continue;
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const run = list[i] as Verification;
      if (seen.has(run)) continue;
      seen.add(run);
      if (suspects(run).some((one) => closes(pass, one)) && known.failures.isAnswered(run))
        dropDoubt(known, run);
    }
  }
}

/** A removed pass may reopen doubts that it had answered earlier. */
function askDoubtsRemoved(known: Kept, pass: Verification): void {
  if (pass.outcome !== 'pass') return;
  for (const run of known.inDoubt) {
    if (!suspects(run).some((one) => closes(pass, one))) continue;
    if (!known.failures.isAnswered(run)) addDoubt(known, run, true);
  }
}

/** What waits for an answer in a session that is read from the store. */
function readIssues(known: Kept, issues: readonly Issue[]): void {
  const waiting = issues.filter(
    ({ id, resolvedSeq }) => resolvedSeq === undefined && id.startsWith('verification:'),
  );
  if (waiting.length === 0) return;
  const byId = new Map(known.runs.map((run) => [run.id, run]));
  for (const issue of waiting) {
    const id = issue.id.slice('verification:'.length);
    awaitAnswer(known, id, issue);
    askAbout(known, id, byId.get(id));
  }
}

/** Whether the next pass is held against what waits under an id, now that `run` has it. */
function askAbout({ asked, failures }: Kept, id: string, run: Verification | undefined): void {
  if (run && isFailure(run) && !failures.isAnswered(run)) asked.delete(id);
  else asked.set(id, run);
}

/** The issue of a failure waits for the pass that answers it. */
export function awaitAnswer({ unanswered }: Kept, id: string, issue: Issue): void {
  // Made anew, because a list that something is pushed to gets room for many.
  unanswered.set(id, unanswered.get(id)?.concat(issue) ?? [issue]);
}

/** The issues that a new pass answers. Each waits no longer. */
export function takeAnswered({ asked, failures, unanswered }: Kept, pass: Verification): Issue[] {
  const answered: Issue[] = [];
  // Only against the new pass: the ones before it were compared when they came.
  for (const [id, run] of asked) {
    if (run && !(run.others ? failures.isAnswered(run) : closes(pass, run))) continue;
    answered.push(...(unanswered.get(id) ?? []));
    unanswered.delete(id);
    asked.delete(id);
  }
  return answered;
}

/** Which failures wait for an answer, after runs turned out to stand apart, or not to. */
export function judgeIssuesAgain(state: RunState, seq: number): void {
  const known = takeInRuns(state);
  const failed = new Map<string, Verification>();
  for (const run of known.runs) if (isFailure(run)) failed.set(`verification:${run.id}`, run);
  for (const issue of state.issues) {
    if (!issue.id.startsWith('verification:')) continue;
    const run = failed.get(issue.id);
    if (!run) continue;
    const isOpen = !standsApart(run) && !known.failures.isAnswered(run);
    if (isOpen === (issue.resolvedSeq === undefined)) continue;
    if (isOpen) {
      delete issue.resolvedSeq;
      awaitAnswer(known, run.id, issue);
      continue;
    }
    issue.resolvedSeq = seq;
    known.unanswered.delete(run.id);
    known.asked.delete(run.id);
  }
}

/** The checks of a session that still fail, newest first. */
export function sessionFailures(state: RunState): Verification[] {
  return takeInRuns(state).failures.open;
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
  const doubted = new Map<string, Verification>();
  known.doubts ??=
    known.unclear.length === 0
      ? []
      : known.unclear.toReversed().flatMap((run) => (run.others ? suspects(run) : run));
  const against = [failures, known.doubts];
  const sameFailures = against.every((list, index) => list === known.against[index]);
  const aside = new Set<string>();
  const documents: FileState[] = [];
  const lostTests: FileState[] = [];
  for (const file of files) {
    const isLost =
      (file.gone === true && isTestFile(nameInside(base, file.path))) ||
      file.testLost !== undefined;
    let entry = before.get(file.path);
    const lastRun = entry?.run;
    if (entry && isSameChange(entry, file) && !(entry.run && known.removed.has(entry.run))) {
      for (const run of known.added)
        if (!isLost && coversBetter(run, entry.run, file, base)) entry.run = run;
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
        testLost: file.testLost,
        printed: file.printed,
        shared: file.shared,
        run: isLost ? undefined : coveringRun(known.passes, file, base),
        refuted: undefined,
        doubted: undefined,
      };
    if (!sameFailures || entry !== before.get(file.path) || entry.run !== lastRun)
      [entry.refuted, entry.doubted] = against.map(
        (list) => entry?.run && contradictingRun(list, entry.run, file, base),
      );
    now.set(file.path, entry);
    if (scratch.has(file.path)) continue;
    // A test that stood there before the session may be the one that failed, so it is told when it went.
    const isOldTest =
      isLost && (file.testLost !== undefined || file.wasThere === true || file.changeCount === 1);
    if (recorded && file.inferred && !isOldTest) aside.add(file.path);
    const { run } = entry;
    const isCovered = run !== undefined && !entry.refuted && !entry.doubted;
    if (!isCovered && isDocument(file)) {
      aside.add(file.path);
      documents.push(file);
      continue;
    }
    if (entry.refuted) refuted.set(file.path, entry.refuted);
    else if (entry.doubted) doubted.set(file.path, entry.doubted);
    if (isCovered) covered.set(file.path, run);
    else if (!aside.has(file.path)) {
      uncovered.push(file);
      if (isLost) lostTests.push(file);
    }
  }
  known.files = now;
  known.cwd = state.cwd;
  known.against = against;
  known.added = [];
  known.removed.clear();
  const [lastPass] = known.passes;
  const newest = known.inOrder.at(-1);
  const subset = known.passedParts.at(-1);
  const unsettled =
    known.unclearMayFail === 0
      ? undefined
      : known.unclear.findLast(
          (run) =>
            mayHaveFailed(run) &&
            files.some((file) => covered.has(file.path) && beganAfter(run, file)),
        );
  known.judgment = {
    failures,
    covered,
    refuted,
    doubted,
    uncovered,
    lostTests,
    aside,
    documents: documents.sort((a, b) => b.lastChangeSeq - a.lastChangeSeq),
    scratch,
    ...(unsettled ? { unsettled } : {}),
    ...(lastPass ? { lastPass } : {}),
    ...(subset && (!lastPass || subset.at > lastPass.at) ? { subsetPass: subset } : {}),
    ...(newest?.outcome === 'unknown' ? { unseen: newest } : {}),
  };
  return known.judgment;
}

const nameInside = (base: string | undefined, path: string) =>
  base !== undefined && isWithinFolder(base, path) ? pathBelow(base, path) : path;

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
    entry.testLost === file.testLost &&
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
