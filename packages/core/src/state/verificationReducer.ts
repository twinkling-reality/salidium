import type { StoredEvent, StoredEventOf } from '@salidium/protocol';
import { detectGitWork } from '../verification/classifyCommand.ts';
import { deriveMcpVerification, deriveVerifications } from '../verification/deriveVerification.ts';
import { closes, isAnswered } from '../verification/judgeRuns.ts';
import { type ChangeLog, clip, shortSha } from './changeLog.ts';
import { applyCommandWrites } from './commandWrites.ts';
import { missedAnEdit } from './editOrder.ts';
import { msBetween } from './fidelity.ts';
import type { Activity, RunState, Turn, Verification } from './runState.ts';
import { judgeTurnsAgain } from './settledTurns.ts';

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

  if (result.gitOperation) {
    state.git.operations.push({ op: result.gitOperation, at: e.ts, callId: a.callId });
    const { commit, push } = result.gitOperation;
    if (commit) recordCommit(state, a, e, log, commit.sha, commit.kind);
    if (push) state.git.pushes.push({ branch: push.branch, at: e.ts, callId: a.callId });
  } else if (!e.isError) {
    const git = a.reading?.git ?? detectGitWork(command);
    const output = result.outputExcerpt;
    if (git.commit && !NOTHING_COMMITTED.test(output)) {
      const sha = /\[[^\]]*\s([0-9a-f]{7,40})\]/.exec(output)?.[1] ?? '';
      recordCommit(state, a, e, log, sha, git.commit.amend ? 'amend' : undefined);
    }
    if (git.push) state.git.pushes.push({ at: e.ts, callId: a.callId });
  }

  const verifications = deriveVerifications(a, e.seq, state.cwd || undefined);
  for (const verification of verifications)
    recordVerification(state, a, verification, e, log, turn);
  applyCommandWrites(state, a, e, log, turn);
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

const NOTHING_COMMITTED = /nothing (?:added )?to commit|no changes added to commit/i;

function recordCommit(
  state: RunState,
  a: Activity,
  e: StoredEvent,
  log: ChangeLog,
  sha: string,
  kind: string | undefined,
): void {
  // An amended commit takes the place of the one before it.
  if (/^amend/.test(kind ?? '')) state.git.commits.pop();
  state.git.commits.push({ sha, at: e.ts, callId: a.callId, ...(kind ? { kind } : {}) });
  if (sha) state.git.head = sha;
  log.add('what', sha ? `Committed ${shortSha(sha)}` : 'Committed', sha ? 'observed' : 'inferred', {
    sha: sha || undefined,
  });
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
  if (verification.outcome === 'fail' || verification.outcome === 'partial') {
    // Its pass can have been read before it.
    const answered = isAnswered(state.verifications, verification);
    state.issues.push({
      id: `verification:${verification.id}`,
      kind: 'commandFailed',
      summary: describeVerification(verification),
      seq: e.seq,
      ts: e.ts,
      callId: a.callId,
      ...(answered ? { resolvedSeq: e.seq } : {}),
    });
  } else if (
    verification.outcome === 'pass' &&
    state.issues.some(
      (issue) => issue.resolvedSeq === undefined && issue.id.startsWith('verification:'),
    )
  ) {
    // Only against the new pass: the ones before it were compared when they came.
    const open = state.issues.filter(
      (issue) => issue.resolvedSeq === undefined && issue.id.startsWith('verification:'),
    );
    const failed = new Set(open.map((issue) => issue.id.slice('verification:'.length)));
    const failures = new Map<string, Verification>();
    for (const run of state.verifications)
      if (failed.has(run.id)) failures.set(`verification:${run.id}`, run);
    for (const issue of open) {
      const failure = failures.get(issue.id);
      const answered =
        !failure ||
        (failure.others ? isAnswered(state.verifications, failure) : closes(verification, failure));
      if (answered) issue.resolvedSeq = e.seq;
    }
  }
}

type RunWords = { outcome: string; runner?: string; caveats?: readonly string[] };

/** Why the result of a run is not known. */
function whyUnknown({ runner, caveats = [] }: RunWords): string {
  const has = (caveat: string) => caveats.includes(caveat);
  const who = runner && runner !== 'npm-script' ? runner : 'The check';
  if (has('no-tests-ran')) return `${who} found no tests to run.`;
  if (has('not-started')) return `${who} did not start: there is no such script or program.`;
  if (has('program-absent'))
    return 'A program of the command was not found, so the records do not show how the check ended.';
  if (has('still-running')) return `${who} is still running.`;
  if (has('background')) return 'The result of the background run was not observed.';
  if (has('source-conflict')) return 'The provider records disagree about the result.';
  if (has('interrupted') || has('not-finished'))
    return `${who} was refused, cancelled or cut off before it finished.`;
  if (has('timed-out')) return `${who} ran out of time.`;
  if (has('maybe-skipped'))
    return `${who} runs only when the step before it fails, and the records do not show whether it ran.`;
  if (has('hidden-by-negation'))
    return `${who} stands behind a "!", so the exit code says the opposite of its result.`;
  if (has('exit-hidden')) {
    const hid = has('hidden-by-pipe') ? 'the pipe' : 'a later step of the command';
    if (has('output-truncated'))
      return `Only a part of the output was recorded, and ${hid} hid the exit code.`;
    return `The output shows no result of ${who.replace(/^The/, 'the')} that can be read, and ${hid} hid its exit code.`;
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
    return 'The printed results passed, but the command ended with an error.';
  if (has('exit-masked'))
    return 'The printed results name a failure, though the command ended without an error.';
  if (has('exit-hidden'))
    return `Read from the printed results; ${
      has('hidden-by-pipe') ? 'the pipe' : 'another step of the command'
    } hid the exit code.`;
  if (has('exit-inferred')) return 'Read from the output; the command reported no exit code.';
  if (has('no-summary-parsed'))
    return 'Read from the exit code; the output showed no result that Salidium can read.';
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
  caveats?: string[];
  visualObservation?: {
    captureId?: string;
    target?: string;
    dimensions?: string;
  };
}): string {
  const runner = v.runner ? ` (${v.runner})` : '';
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
    if (v.outcome === 'partial') return `Tests passed but command failed${runner}`;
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
  if (v.outcome === 'partial') return `${label} passed but command failed${runner}`;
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

  const turn = a.turnId ? state.turns.find((candidate) => candidate.id === a.turnId) : undefined;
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

  const [derived] = deriveVerifications(a, e.seq, state.cwd || undefined);
  if (derived) {
    const conflict: Verification = {
      ...derived,
      outcome: 'unknown',
      counts: undefined,
      exit: { observation: 'unknown' },
      outcomeEpistemic: 'observed',
      caveats: [...new Set([...derived.caveats, 'source-conflict'])],
      failureExcerpt: undefined,
    };
    recordVerification(state, a, conflict, e, log, turn);
  } else if (previous && a.input.kind === 'command') {
    const conflict: Verification = {
      ...previous,
      at: endedAt,
      seq: e.seq,
      outcome: 'unknown',
      counts: undefined,
      exit: { observation: 'unknown' },
      outcomeEpistemic: 'observed',
      caveats: [...new Set([...previous.caveats, 'source-conflict'])],
      failureExcerpt: undefined,
    };
    recordVerification(state, a, conflict, e, log, turn);
  }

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
        truncated: false,
        interrupted: e.interrupted || e.cause === 'interrupted' || undefined,
        timedOut: e.cause === 'timeout' || undefined,
      };
    }
    if (inconclusive) a.exit = { observation: 'unknown' };
    const turn = a.turnId ? state.turns.find((t) => t.id === a.turnId) : undefined;
    const verifications = deriveVerifications(a, e.seq, state.cwd || undefined);
    for (const verification of verifications)
      recordVerification(state, a, verification, e, log, turn);
    applyCommandWrites(state, a, e, log, turn);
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
    const turn = a.turnId ? state.turns.find((t) => t.id === a.turnId) : undefined;
    const verification = deriveMcpVerification(a, e.seq, Object.keys(state.files));
    if (verification) {
      recordVerification(state, a, verification, e, log, turn);
      return;
    }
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
