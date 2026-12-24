import type { FileState, RunState, Verification } from '../state/runState.ts';
import { coveringRun, fullCodePasses, newestRun, openFailures } from './judgeRuns.ts';

export interface SessionJudgment {
  /** Checks that still fail, newest first. */
  failures: Verification[];
  /** Changed files with the run that covers their last edit. */
  covered: Map<string, Verification>;
  /** Changed files no full check covers. */
  uncovered: FileState[];
  /** Files that only words name, beside recorded ones: shown, and no check has to cover them. */
  aside: ReadonlySet<string>;
  /** The newest full pass of a kind that covers code, whether or not it still covers anything. */
  lastPass?: Verification;
  /** The newest pass of a part, when it is newer than any full pass. */
  subsetPass?: Verification;
  /** The newest run whose result was not seen, when nothing newer passed or failed. */
  unseen?: Verification;
}

const lastJudgment = new WeakMap<RunState, { basis: string; judgment: SessionJudgment }>();

/**
 * What the checks of a session show, for everything that states a verdict. It is asked after almost
 * every event, and helpers go on for thousands of them after a turn has ended. So the answer is kept
 * until a file or a run changes: each change of one gives it the number of the event.
 */
export function judgeSession(state: RunState): SessionJudgment {
  const basis = basisOf(state);
  const known = lastJudgment.get(state);
  if (known?.basis === basis) return known.judgment;
  const judgment = judge(state);
  lastJudgment.set(state, { basis, judgment });
  return judgment;
}

function basisOf(state: RunState): string {
  let runs = 0;
  for (const run of state.verifications) runs += run.seq;
  let files = 0;
  let edits = 0;
  let named = 0;
  for (const path in state.files) {
    files += 1;
    edits += state.files[path]?.lastChangeSeq ?? 0;
    if (state.files[path]?.inferred) named += 1;
  }
  return `${state.verifications.length} ${runs} ${files} ${named} ${edits} ${state.cwd}`;
}

function judge(state: RunState): SessionJudgment {
  const passes = fullCodePasses(state.verifications);
  const covered = new Map<string, Verification>();
  const uncovered: FileState[] = [];
  const files = Object.values(state.files);
  const recorded = files.some((file) => !file.inferred);
  const aside = new Set<string>();
  for (const file of files) {
    if (recorded && file.inferred) aside.add(file.path);
    const run = coveringRun(passes, file, state.cwd || undefined);
    if (run) covered.set(file.path, run);
    else if (!aside.has(file.path)) uncovered.push(file);
  }
  const [lastPass] = passes;
  const codeRuns = state.verifications.filter((run) => run.method !== 'design');
  const newest = newestRun(codeRuns);
  const subset = newestRun(
    codeRuns.filter((run) => run.outcome === 'pass' && run.scope === 'partial'),
  );
  return {
    failures: openFailures(state.verifications),
    covered,
    uncovered,
    aside,
    ...(lastPass ? { lastPass } : {}),
    ...(subset && (!lastPass || subset.at > lastPass.at) ? { subsetPass: subset } : {}),
    ...(newest?.outcome === 'unknown' ? { unseen: newest } : {}),
  };
}
