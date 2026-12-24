import type { FileState, RunState, Verification } from '../state/runState.ts';
import { coveringRun, fullCodePasses, newestRun, openFailures } from './judgeRuns.ts';

export interface SessionJudgment {
  /** Checks that still fail, newest first. */
  failures: Verification[];
  /** Changed files with the run that covers their last edit. */
  covered: Map<string, Verification>;
  /** Changed files no full check covers. */
  uncovered: FileState[];
  /** The newest full pass of a kind that covers code, whether or not it still covers anything. */
  lastPass?: Verification;
  /** The newest pass of a part, when it is newer than any full pass. */
  subsetPass?: Verification;
  /** The newest run whose result was not seen, when nothing newer passed or failed. */
  unseen?: Verification;
}

/** What the checks of a session show, for everything that states a verdict. */
export function judgeSession(state: RunState): SessionJudgment {
  const passes = fullCodePasses(state.verifications);
  const covered = new Map<string, Verification>();
  const uncovered: FileState[] = [];
  for (const file of Object.values(state.files)) {
    const run = coveringRun(passes, file, state.cwd || undefined);
    if (run) covered.set(file.path, run);
    else uncovered.push(file);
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
    ...(lastPass ? { lastPass } : {}),
    ...(subset && (!lastPass || subset.at > lastPass.at) ? { subsetPass: subset } : {}),
    ...(newest?.outcome === 'unknown' ? { unseen: newest } : {}),
  };
}
