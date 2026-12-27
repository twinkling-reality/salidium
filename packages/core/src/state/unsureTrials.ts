import { KEPT_BY_GIT } from '../shell/changes.ts';
import { type DerivedRun, lostText } from '../verification/deriveVerification.ts';
import {
  compareRuns,
  isFailure,
  newestRun,
  repeats,
  standsApart,
  suspects,
} from '../verification/judgeRuns.ts';
import { type CommandPlan, planCommand } from '../verification/planCommand.ts';
import { isCell, leftRunning } from './codeCells.ts';
import type { Activity, RunState, Verification } from './runState.ts';

/*
 * `cp a.ts /tmp/a; sed -i s/1/2/ a.ts; npm test; cp /tmp/a a.ts`: `sed` says nothing where it finds no
 * 1. Then the tests looked at the file as it is, and a failure of them is one of the project. So such
 * a failure is put aside only behind a pass of the same check on the same files. Both together show
 * that the change was made. A pass of such a run answers nothing, which hides no failure.
 */

/** Takes the mark of a trial away where the session does not show that its change was made. */
export function settleTrials(state: RunState, a: Activity, runs: DerivedRun[]): Verification[] {
  if (!runs.some(({ trial }) => trial?.unsure)) return runs;
  return runs.map((run) => {
    const { still, trial, ...rest } = run;
    if (!trial) return rest;
    const { unsure, ...mark } = trial;
    const isShown =
      !unsure ||
      run.outcome === 'pass' ||
      (still === true && isFailure(run) && passedOnTheSame(state, a, run, runs));
    return isShown ? { ...rest, trial: mark } : rest;
  });
}

/** Whether the same check, over the same or more, passed last before it, and no file changed since. */
function passedOnTheSame(
  state: RunState,
  a: Activity,
  run: DerivedRun,
  runs: readonly DerivedRun[],
): boolean {
  const isBefore = (one: Verification) =>
    !standsApart(one) &&
    compareRuns(one, run) < 0 &&
    suspects(run).every((each) => repeats(one, each));
  const own = runs.findLast(isBefore);
  if (own) return own.outcome === 'pass' && own.still === true;
  const last = newestRun(
    state.verifications.filter((one) => one.callId !== a.callId && isBefore(one)),
  );
  return !last?.stale && hasStayed(state, last, run, a, (one) => one.callId === a.callId);
}

/**
 * Whether the same check passed last before a call that went to another commit, and until the run
 * only `goes`, the calls that went there, changed a file.
 */
export function passedBefore(
  state: RunState,
  run: Verification,
  callId: string,
  goes: ReadonlySet<string> = new Set(),
): boolean {
  const [from, a] = [state.activities[callId], state.activities[run.callId]];
  if (!from || !a) return false;
  const isBefore = (one: Verification) =>
    !standsApart(one) &&
    one.callId !== callId &&
    one.at <= from.startedAt &&
    suspects(run).every((each) => repeats(one, each));
  const last = newestRun(state.verifications.filter(isBefore));
  return hasStayed(state, last, run, a, (one) => goes.has(one.callId));
}

/** Whether a run passed, and no call from then until `a`, which held `run`, changed a file. */
function hasStayed(
  state: RunState,
  last: Verification | undefined,
  run: Verification,
  a: Activity,
  isKnown: (one: Activity) => boolean,
): boolean {
  // Between two requests a person can have changed a file, and no record tells it.
  if (last?.outcome !== 'pass' || last.turnId !== run.turnId) return false;
  const from = last.startedAt ?? last.at;
  return Object.values(state.activities).every(
    (one) =>
      isKnown(one) ||
      one.startedAt > a.startedAt ||
      (one.endedAt !== undefined && one.endedAt < from) ||
      leavesFiles(state, one, last),
  );
}

const ONLY_LOOKS: ReadonlySet<Activity['kind']> = new Set([
  'fileRead',
  'search',
  'webFetch',
  'webSearch',
  'plan',
  'question',
]);

/** Whether a step surely left the files as they are. Of the command of the pass: behind that. */
function leavesFiles(state: RunState, one: Activity, pass: Verification): boolean {
  if (ONLY_LOOKS.has(one.kind) || (isCell(one) && !leftRunning(one))) return true;
  if (one.input.kind !== 'command' || lostText(one)) return false;
  const changed = one.result?.kind === 'command' ? one.result.changed : undefined;
  if (changed && (changed.files.length > 0 || changed.more)) return false;
  // An earlier trial that put back all that it changed.
  const isOwn = ({ callId }: Verification) => callId === one.callId;
  if (state.verifications.some((run) => isOwn(run) && run.trial?.alone)) return true;
  const { command, cwd = state.cwd || undefined } = one.input;
  return changesNothing(planCommand(one.whole ?? command, cwd), isOwn(pass) ? pass : undefined);
}

/** `behind`: only what the command does behind this run counts, and what it does at any time. */
function changesNothing(plan: CommandPlan, behind?: Verification): boolean {
  const { moments, works, checks, damaged, lost } = plan;
  const run = behind && checks.findIndex(({ place }) => place === behind.place);
  const from = run === undefined ? 0 : moments.findIndex(({ check }) => check === run);
  if (damaged || lost || from < 0) return false;
  return moments.every(
    ({ work, beside, of }, at) =>
      work === undefined ||
      (at < from && !beside) ||
      // What the check itself writes it wrote before its failure as well.
      (of !== undefined && of === run) ||
      (works[work]?.touches ?? []).every(({ aside, compared, path }) =>
        Boolean(aside || compared || path?.startsWith(KEPT_BY_GIT)),
      ),
  );
}
