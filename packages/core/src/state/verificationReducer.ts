import type { ExitStatus, StoredEvent, StoredEventOf } from '@salidium/protocol';
import type { CommandWrite } from '../shell/commandWrites.ts';
import {
  deriveMcpVerification,
  deriveVerifications,
  lostText,
} from '../verification/deriveVerification.ts';
import { isFailure, standsApart } from '../verification/judgeRuns.ts';
import { awaitAnswer, takeAnswered, takeInRuns } from '../verification/judgeSession.ts';
import { planCommand } from '../verification/planCommand.ts';
import { stepsIn } from '../verification/recordedLines.ts';
import { doubtGit, followGit, recheckOtherSpans } from './aside.ts';
import { type ChangeLog, clip } from './changeLog.ts';
import { applyCommandWrites, knownName } from './commandWrites.ts';
import { missedAnEdit } from './editOrder.ts';
import { commandVerdict, endedWell, failedEventVerdict, msBetween } from './fidelity.ts';
import { recordGitWork } from './gitWork.ts';
import { findQuiet } from './quietCommits.ts';
import type { Activity, Issue, RunState, Turn, Verification } from './runState.ts';
import { judgeTurnsAgain } from './settledTurns.ts';
import { turnById } from './turns.ts';
import { settleTrials } from './unsureTrials.ts';

const READ_ONLY_COMMAND =
  /^\s*(ls|cat|head|tail|grep|rg|find|fd|pwd|which|echo|wc|tree|stat|file|du|df|env|printenv|git\s+(status|log|diff|show|blame|branch|remote|rev-parse|ls-files)|sed\s+-n|awk|jq|less|more|type|node\s+-e|python3?\s+-c|open|curl\s+-s)\b/;

export function onCommandCompleted(
  state: RunState,
  a: Activity,
  e: StoredEventOf<'tool.completed'>,
  log: ChangeLog,
  turn: Turn | undefined,
) {
  if (a.input.kind !== 'command' || e.result.kind !== 'command') return;
  const command = a.input.command;
  const result = e.result;

  const verdict = commandVerdict(result.exit, e.isError);
  recordGitWork(state, a, e, log, result.outputExcerpt, verdict, result.gitOperation);
  findQuiet(state, a, result.outputExcerpt, log);

  const verifications = runsOf(state, a, e.seq);
  for (const verification of verifications)
    recordVerification(state, a, verification, e, log, turn);
  forgetTrials(state, a, verifications);
  applyCommandWrites(state, a, e, log, turn);
  followGit(state, a, e, result.outputExcerpt, log, verifications.length > 0);
  if (verifications.length > 0) return;

  if (e.isError) {
    state.issues.push({
      id: `command:${e.id}`,
      kind: 'commandFailed',
      summary: `Command failed: ${clip(command, 100)}`,
      seq: e.seq,
      ts: e.ts,
      callId: a.callId,
    });
    log.add('what', `Command failed: ${clip(command, 100)}`, 'observed', { exit: result.exit });
    return;
  }
  if (!READ_ONLY_COMMAND.test(command) && (a.durationMs ?? 0) >= 30_000) {
    log.add(
      'what',
      `Ran ${clip(command, 110)} (${Math.round((a.durationMs ?? 0) / 1000)}s)`,
      'observed',
    );
  }
}

/** The runs of a finished command, held against what the session did before it. */
export function runsOf(state: RunState, a: Activity, seq: number): Verification[] {
  const { activities, cwd, provider } = state;
  const earlier = () => Object.values(activities).filter((one) => one.seqCalled < a.seqCalled);
  return settleTrials(state, a, deriveVerifications(a, seq, cwd || undefined, provider, earlier));
}

/**
 * Takes the changes of a trial out of what its command wrote. The write behind the run put the file
 * back, and the one before it was made for the run alone. What the command wrote before those stands.
 */
export function forgetTrials(state: RunState, a: Activity, runs: readonly Verification[]): void {
  const trials = runs.flatMap(({ trial, place }) => (trial ? [{ file: trial.file, place }] : []));
  if (trials.length === 0 || a.input.kind !== 'command' || !a.writes) return;
  const { command, cwd = state.cwd || undefined } = a.input;
  const { body, checks, works } = planCommand(a.whole ?? command, cwd);
  for (const path of new Set(trials.map(({ file }) => file))) {
    const isOf = (one: { path: string; movedFrom?: string }) =>
      one.path === path || one.movedFrom === path;
    // The writes of the file, and the places of the checks between them.
    let order = [...stepsIn(body)].flatMap(({ check, work }): Array<'write' | number> => {
      if (check !== undefined) return [checks[check]?.place ?? 0];
      return works[work ?? -1]?.files.some(isOf) ? ['write'] : [];
    });
    for (const { file, place } of trials) {
      const at = file === path && place !== undefined ? order.indexOf(place) : -1;
      if (at < 0) continue;
      const around = [order.lastIndexOf('write', at), order.indexOf('write', at)];
      order = order.filter((_, index) => !around.includes(index));
    }
    const last = order.lastIndexOf('write');
    const next = order[last + 1];
    const written: CommandWrite | undefined = a.writes.files.findLast(isOf);
    // Only the last write of a file has a place, and any before the next check says the same.
    const left: CommandWrite[] =
      last >= 0 && written
        ? [{ path, change: 'update', place: Number(next ?? written.place + 1) - 1 }]
        : [];
    a.writes = { ...a.writes, files: [...a.writes.files.filter((one) => !isOf(one)), ...left] };
    // An earlier record of the command may not have shown that it was one.
    const name = knownName(state, path);
    if (last < 0)
      state.unreadChanges = state.unreadChanges?.filter(
        (one) => one.callId !== a.callId || one.path !== name,
      );
  }
}

/** Records a derived verification: state, turn linkage, issue tracking, and one history line. */
export function recordVerification(
  state: RunState,
  a: Activity,
  verification: Verification,
  e: StoredEvent,
  log: ChangeLog,
  turn: Turn | undefined,
  logChange = true,
) {
  judgeTurnsAgain(state);
  if (missedAnEdit(state, verification)) verification.stale = true;
  state.verifications.push(verification);
  turn?.verificationIds.push(verification.id);
  if (logChange) {
    log.add('verified', describeVerification(verification), verification.outcomeEpistemic, {
      outcome: verification.outcome,
      runner: verification.runner,
      method: verification.method,
      counts: verification.counts,
      caveats: verification.caveats,
    });
  }
  const known = takeInRuns(state);
  if (isFailure(verification) && !standsApart(verification)) {
    // Its pass can have been read before it.
    const answered = known.failures.isAnswered(verification);
    const issue: Issue = {
      id: `verification:${verification.id}`,
      kind: 'commandFailed',
      summary: describeVerification(verification),
      seq: e.seq,
      ts: e.ts,
      callId: a.callId,
      ...(answered ? { resolvedSeq: e.seq } : {}),
    };
    state.issues.push(issue);
    if (!answered) awaitAnswer(known, verification.id, issue);
  } else if (verification.outcome === 'pass' || standsApart(verification))
    // A trial answers what an earlier record of itself had left open, and nothing else.
    for (const issue of takeAnswered(known, verification)) issue.resolvedSeq = e.seq;
}

type RunWords = Pick<Partial<Verification>, 'runner' | 'broke' | 'exit'> & {
  outcome: string;
  caveats?: readonly string[];
};

/** Why the result of a run is not known. */
function whyUnknown({ runner, broke, caveats = [] }: RunWords): string {
  const has = (caveat: string) => caveats.includes(caveat);
  const who = runner && runner !== 'npm-script' ? runner : 'The check';
  const its = who.replace(/^The/, 'the');
  if (has('no-tests-ran')) return `${who} found no tests to run.`;
  if (has('not-reached'))
    return `${who} did not run, because an earlier step of the command failed.`;
  if (has('port-in-use'))
    return `${who} did not start, because the address of its server was already in use.`;
  if (has('not-started')) return `${who} did not start: there is no such script or program.`;
  if (has('program-absent'))
    return 'A program of the command was not found, so the records do not show how the check ended.';
  if (has('still-running')) return `${who} is still running.`;
  if (has('background')) return 'The result of the background run was not observed.';
  if (has('source-conflict')) return 'The provider records disagree about the result.';
  if (has('interrupted') || has('not-finished'))
    return `${who} was refused, cancelled or cut off before it finished.`;
  if (has('timed-out')) return `${who} ran out of time.`;
  if (has('maybe-skipped')) return `The records do not show whether ${its} ran.`;
  if (has('hidden-by-negation'))
    return `${who} stands behind a "!", so the exit code says the opposite of its result.`;
  if (has('withheld')) return 'The output was not kept, because the command read a sensitive file.';
  if (has('failure-not-attributed'))
    return 'The command failed, and its output does not say which of its steps did.';
  if (has('too-many-checks')) return 'The command holds more checks than Salidium tells apart.';
  if (has('result-shared'))
    return 'The command printed a result, and the records do not show whether it belongs to this check.';
  if (has('failure-shared'))
    return 'The command printed a failure, and the records do not show whether it belongs to this check.';
  if (broke === 'command')
    return 'The printed results passed, the command ended with an error, and the records do not show which step failed.';
  if (has('script-goes-on')) return 'The records do not show how the script ended after its tests.';
  if (has('script'))
    return 'The script ended without an error, and the records do not show what it checked.';
  if (has('tests-only'))
    return 'All of its tests passed. Only a part of the output came through, and it would not show an error outside of them.';
  if (has('part-hidden'))
    return 'Only a part of the output came through, and it does not show how the check ended.';
  if (has('exit-hidden')) {
    const hid = has('hidden-by-pipe') ? 'the pipe' : 'a later step of the command';
    if (has('output-truncated'))
      return `Only a part of the output was recorded, and ${hid} hid the exit code.`;
    return has('no-summary-parsed')
      ? `The output shows no result of ${its} that can be read, and ${hid} hid its exit code.`
      : `The printed result may not be the last word of ${its}, and ${hid} hid its exit code.`;
  }
  return 'The records do not show how it ended.';
}

/**
 * What limits the result of a run, in one sentence for a person, or nothing when nothing does.
 * Every view takes the words from here, so that none claims more than another.
 */
export function explainRun(run: RunWords): string | undefined {
  if (run.outcome === 'unknown') return whyUnknown(run);
  const has = (caveat: string) => run.caveats?.includes(caveat) ?? false;
  if (has('failure-printed')) return 'Read from the output, which says that this step failed.';
  if (has('failure-not-attributed'))
    return 'The command ran other steps too, and its output does not say which one failed.';
  if (has('exit-summary-mismatch'))
    return endedWell(run)
      ? 'The printed results passed, and the output says that the run failed.'
      : 'The printed results passed, but the command ended with an error.';
  if (has('exit-masked'))
    return 'The printed results name a failure, though the command ended without an error.';
  if (run.broke === 'command') return 'Its results passed, and the command ended with an error.';
  if (has('exit-hidden'))
    return `Read from the printed results; ${
      has('hidden-by-pipe') ? 'the pipe' : 'another step of the command'
    } hid the exit code.`;
  if (has('exit-inferred')) return 'Read from the output; the command reported no exit code.';
  // Of `npm test > /dev/null && echo OK || echo FAILED` its last word tells it, and no exit code.
  if (has('no-summary-parsed'))
    return 'Read from how the command ended; the output showed no result that Salidium can read.';
  if (has('scope-unknown'))
    return 'A script of the project ran it, and what it covers is not known.';
  if (has('scope-partial')) return 'It ran a part only.';
  if (has('output-truncated')) return 'Only a part of its output was recorded.';
  return undefined;
}

export function describeVerification(v: {
  method: string;
  runner?: string;
  outcome: string;
  counts?: { passed?: number; failed?: number; skipped?: number; total?: number };
  scope?: string;
  exit?: ExitStatus;
  caveats?: string[];
  visualObservation?: {
    captureId?: string;
    target?: string;
    dimensions?: string;
  };
}): string {
  const runner = v.runner ? ` (${v.runner})` : '';
  const failed = endedWell(v) ? 'the run failed' : 'command failed';
  const c = v.counts;
  const partial = v.caveats?.includes('scope-unknown')
    ? ' [coverage not known]'
    : v.scope === 'partial'
      ? ' [subset]'
      : '';
  if (v.method === 'design' && v.visualObservation) {
    const obsParts = [
      v.visualObservation.captureId,
      v.visualObservation.target,
      v.visualObservation.dimensions,
    ].filter(Boolean);
    const obsDetail = obsParts.length > 0 ? ` [${obsParts.join(' · ')}]` : '';
    if (v.outcome === 'pass') return `Visual capture${obsDetail} passed${runner}`;
    if (v.outcome === 'fail') return `Visual capture${obsDetail} failed${runner}`;
    return `Visual capture${obsDetail} result unknown${runner}`;
  }
  if (v.method === 'test') {
    if (v.outcome === 'pass') {
      if (c?.total !== undefined && c.total > 0) {
        const skipped = c.skipped ? `, ${c.skipped} skipped` : '';
        return `${c.passed ?? 0}/${c.total} tests passed${skipped}${runner}${partial}`;
      }
      return `Tests passed${runner}${partial}${v.caveats?.includes('exit-inferred') ? ' (exit inferred)' : ''}`;
    }
    if (v.outcome === 'fail') {
      if (c?.failed !== undefined && c.failed > 0)
        return `${c.failed} of ${c.total ?? '?'} tests failed${runner}${partial}`;
      return `Tests failed${runner}${partial}`;
    }
    if (v.outcome === 'partial') return `Tests passed but ${failed}${runner}`;
    if (v.caveats?.includes('no-tests-ran')) return `No tests ran${runner}`;
    return `Test run result not known${runner}`;
  }
  const label =
    v.method === 'typecheck'
      ? 'Typecheck'
      : v.method === 'lint'
        ? 'Lint'
        : v.method === 'build'
          ? 'Build'
          : v.method === 'design'
            ? 'Design check'
            : 'Check';
  if (v.outcome === 'pass') return `${label} passed${runner}`;
  if (v.outcome === 'fail')
    return `${label} failed${runner}${c?.failed ? ` (${c.failed} error${c.failed === 1 ? '' : 's'})` : ''}`;
  if (v.outcome === 'partial') return `${label} passed but ${failed}${runner}`;
  return `${label} result not known${runner}`;
}

/**
 * Two explicit terminal records disagree about one call. Preserve both as evidence, but do not
 * let arrival order select a winner.
 */
export function markSourceConflict(
  state: RunState,
  a: Activity,
  e: StoredEventOf<'tool.completed'> | StoredEventOf<'tool.failed'>,
  log: ChangeLog,
): void {
  const evidenceIds = [...new Set([...a.eventIds, e.id])].sort();
  const incomingIsFailure = e.kind === 'tool.failed' || e.isError;
  const priorFailureCounted = a.status === 'failed' || a.isError;
  if (incomingIsFailure && !priorFailureCounted) state.counters.toolFailures += 1;

  const turn = turnById(state, a.turnId);
  const previous = state.verifications.find((v) => v.callId === a.callId);
  judgeTurnsAgain(state);
  state.verifications = state.verifications.filter((v) => v.callId !== a.callId);
  if (turn)
    turn.verificationIds = turn.verificationIds.filter(
      (id) => id !== a.callId && !id.startsWith(`${a.callId}#`),
    );
  state.issues = state.issues.filter((issue) => issue.callId !== a.callId);
  state.review = state.review.filter(
    (item) =>
      !(item.rule === 'verification-failed' && item.refs.some((ref) => evidenceIds.includes(ref))),
  );

  const endedAt = a.endedAt && a.endedAt > e.ts ? a.endedAt : e.ts;
  const incomingDuration = e.durationMs ?? msBetween(a.startedAt, e.ts) ?? 0;
  a.endedAt = endedAt;
  a.durationMs = Math.max(a.durationMs ?? 0, incomingDuration);
  a.seqCompleted = e.seq;
  a.eventIds = evidenceIds;
  a.status = 'unknown';
  a.sourceConflict = true;
  a.isError = false;
  a.errorExcerpt = undefined;
  a.failureCause = undefined;
  a.exit = { observation: 'unknown' };
  a.result = {
    kind: 'command',
    exit: { observation: 'unknown' },
    outputExcerpt: '',
    outputChars: 0,
    truncated: false,
  };
  state.running = state.running.filter((id) => id !== a.callId);

  // Of a long command whose text is not here any more only the earlier rows tell its checks.
  const [derived = previous] = lostText(a)
    ? []
    : deriveVerifications(a, e.seq, state.cwd || undefined, state.provider);
  if (derived && a.input.kind === 'command') {
    const { sum, step, broke, printed, trial, aside, ...known } = derived;
    const conflict: Verification = {
      ...known,
      at: endedAt,
      seq: e.seq,
      outcome: 'unknown',
      counts: undefined,
      exit: { observation: 'unknown' },
      outcomeEpistemic: 'observed',
      caveats: [...new Set([...derived.caveats, 'source-conflict'])],
      failureExcerpt: undefined,
    };
    recordVerification(state, a, conflict, e, log, turn);
  }
  doubtGit(state, a, e.seq, log);
  recheckOtherSpans(state, e.seq, log);

  const reviewId = `source-conflict:${a.callId}`;
  if (!state.review.some((item) => item.id === reviewId && item.resolvedSeq === undefined)) {
    const label = 'Conflicting tool results';
    const instance = clip(a.input.kind === 'command' ? a.input.command : a.title, 120);
    state.review.push({
      id: reviewId,
      rule: 'source-conflict',
      severity: 'high',
      label,
      instance,
      summary: `${label}: ${instance}`,
      detail: 'The provider records disagree about whether this call succeeded.',
      refs: [...evidenceIds],
      createdSeq: e.seq,
      createdAt: endedAt,
      epistemic: 'observed',
    });
    log.add('review', `${label}: ${instance}`, 'observed', {
      rule: 'source-conflict',
      severity: 'high',
    });
  }
}

export function recordToolFailure(
  state: RunState,
  a: Activity,
  e: StoredEventOf<'tool.failed'>,
  log: ChangeLog,
) {
  if (a.kind === 'command' && a.input.kind === 'command') {
    // Without an exit code the command may never have run: it was refused, cancelled or cut off.
    const inconclusive = e.exit?.observation !== 'explicit';
    if (!a.result) {
      a.result = {
        kind: 'command',
        exit: inconclusive
          ? { observation: 'unknown' }
          : (e.exit ?? { observation: 'inferred-failure' }),
        outputExcerpt: e.errorExcerpt,
        outputChars: e.errorExcerpt.length,
        truncated: e.truncated === true,
        interrupted: e.interrupted || e.cause === 'interrupted' || undefined,
        timedOut: e.cause === 'timeout' || undefined,
      };
    }
    if (inconclusive) a.exit = { observation: 'unknown' };
    const refused = e.cause === 'rejected' || e.cause === 'denied';
    recordGitWork(state, a, e, log, e.errorExcerpt, refused ? 'refused' : failedEventVerdict(e));
    if (!refused) findQuiet(state, a, e.errorExcerpt, log);
    const turn = turnById(state, a.turnId);
    const verifications = runsOf(state, a, e.seq);
    for (const verification of verifications)
      recordVerification(state, a, verification, e, log, turn);
    forgetTrials(state, a, verifications);
    applyCommandWrites(state, a, e, log, turn);
    followGit(state, a, e, e.errorExcerpt, log, verifications.length > 0);
    if (verifications.length > 0) return;
    if (e.interrupted) {
      log.add('what', `Interrupted: ${clip(a.input.command, 100)}`, 'observed');
      return;
    }
    state.issues.push({
      id: `command:${e.id}`,
      kind: 'commandFailed',
      summary: `Command failed: ${clip(a.input.command, 100)}`,
      seq: e.seq,
      ts: e.ts,
      callId: a.callId,
    });
    log.add('what', `Command failed: ${clip(a.input.command, 100)}`, 'observed', { exit: e.exit });
    return;
  }
  if (a.kind === 'mcp' || a.input.kind === 'mcp') {
    const turn = turnById(state, a.turnId);
    const verification = deriveMcpVerification(a, e.seq, Object.keys(state.files));
    if (verification) {
      recordVerification(state, a, verification, e, log, turn);
      return;
    }
  }
  if (e.cause === 'interrupted') {
    log.add('what', `Interrupted: ${a.title}`, 'observed');
    return;
  }
  state.issues.push({
    id: `tool:${e.id}`,
    kind: 'toolError',
    summary: `${a.title} failed`,
    seq: e.seq,
    ts: e.ts,
    callId: a.callId,
  });
  log.add('what', `${a.title} failed`, 'observed');
}
