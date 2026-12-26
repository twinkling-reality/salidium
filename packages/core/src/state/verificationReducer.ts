import type { GitOperation, StoredEvent, StoredEventOf } from '@salidium/protocol';
import { detectGitWork } from '../verification/classifyCommand.ts';
import { deriveMcpVerification, deriveVerifications } from '../verification/deriveVerification.ts';
import { isElsewhere, resolveFolder } from '../verification/folders.ts';
import { awaitAnswer, takeAnswered, takeInRuns } from '../verification/judgeSession.ts';
import { type ChangeLog, clip, shortSha } from './changeLog.ts';
import { applyCommandWrites } from './commandWrites.ts';
import { missedAnEdit } from './editOrder.ts';
import { commandVerdict, failedEventVerdict, msBetween, type TerminalVerdict } from './fidelity.ts';
import type { Activity, Issue, RunState, Turn, Verification } from './runState.ts';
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

  const verdict = commandVerdict(result.exit, e.isError);
  recordGitWork(state, a, e, log, result.outputExcerpt, verdict, result.gitOperation);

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

/** What Git itself prints of a commit that it made: its branch, or a detached HEAD, and its id. */
const COMMITTED = /^[ \t]*\[([^\s\]]+)(?: [^\]\n]*)? ([0-9a-f]{7,40})\]/m;
const NO_BRANCH = /^(?:HEAD|detached)\b/;
/** And of one that it did not make. Any other error can be that of another step. */
const NOT_COMMITTED =
  /^(?:fatal: (?:not a git repository|failed to write commit object)|error: Committing is not possible|Aborting commit)/im;
/** The status says this too, also right behind a commit that was made. */
const NOTHING_TO_COMMIT = /nothing (?:added )?to commit|no changes added to commit/i;
const NOT_PUSHED =
  /^(?:error: failed to push|hint: (?:Updates were rejected|See the 'Note about fast-forwards')|fatal: (?:not a git repository|The current branch|No configured push|unable to access|Could not read from remote))/m;

/**
 * What Git itself says that it pushed: `main -> main`, a line for each branch or tag. Of what it
 * fetched it names the other side: `main -> origin/main` or `main -> FETCH_HEAD`.
 */
function pushedIn(output: string): { branch?: string } | undefined {
  let pushed: { branch?: string } | undefined;
  for (const line of output.split('\n')) {
    if (line === 'Everything up-to-date') pushed ??= {};
    const [left = '', right = ''] = /^ [ *+-] /.test(line) ? line.split(' -> ') : [];
    const [from, [to]] = [left.trim().split(/\s+/).at(-1), right.trim().split(/\s+/)];
    if (!to || to === 'FETCH_HEAD' || to.endsWith(`/${from}`)) continue;
    pushed = left.includes('[new tag]') ? (pushed ?? {}) : { branch: to };
  }
  return pushed;
}

type Commit = RunState['git']['commits'][number];

/** Puts one at its time. The record of a helper is read after the whole record of the session. */
function putAtItsTime<T extends { at: string }>(list: T[], one: T): void {
  list.splice(list.findLastIndex(({ at }) => at <= one.at) + 1, 0, one);
}

/**
 * The commit and the push in a command. Git's own line tells of them, else the end of the whole
 * command. What neither tells is kept as not known. A better record of the same call can tell it
 * later, and tells what is known once more.
 */
export function recordGitWork(
  state: RunState,
  a: Activity,
  e: StoredEventOf<'tool.completed'> | StoredEventOf<'tool.failed'>,
  log: ChangeLog,
  output: string,
  verdict: TerminalVerdict | 'refused',
  op?: GitOperation,
): void {
  if (a.input.kind !== 'command') return;
  const { git } = state;
  const { callId } = a;
  // Codex can name the folder of a call from that of the session on.
  const from = a.input.cwd ? resolveFolder(state.cwd, a.input.cwd) : state.cwd;
  const work = a.reading?.git ?? detectGitWork(a.input.command, from ?? undefined);
  const isNew = (known: Array<{ callId?: string }>) => !known.some((one) => one.callId === callId);
  // An end with 1 that only means "no" can also be that of a step before the one that was asked.
  const isAnswer =
    e.kind === 'tool.completed' && e.result.kind === 'command' && e.result.exit.answer === 1;
  const wasMade = (what: 'commit' | 'push', isTold: boolean, isDenied: boolean) => {
    const end = work.ends?.[what];
    if (verdict === 'refused') return false;
    // Its own good end tells more than words, which can be those of another step.
    if (isTold || (verdict === 'pass' && end !== 'hidden' && !isAnswer)) return true;
    if (isDenied) return false;
    return verdict === 'fail' && !end ? false : undefined;
  };
  if (git.unsure) git.unsure = git.unsure.filter((one) => one.callId !== callId);
  const keepUnsure = (what: 'commit' | 'push') => {
    git.unsure ??= [];
    putAtItsTime(git.unsure, { what, at: e.ts, callId });
  };
  if (op && isNew(git.operations)) git.operations.push({ op, at: e.ts, callId });
  if (isNew(git.commits)) {
    const [, name, printed = ''] = COMMITTED.exec(output) ?? [];
    const read = { sha: printed, kind: work.commit?.amend ? 'amend' : undefined, branch: name };
    const { sha, kind, branch = '' } = op?.commit ?? read;
    const isDenied = NOT_COMMITTED.test(output) || (!work.status && NOTHING_TO_COMMIT.test(output));
    const made = op?.commit || (work.commit && wasMade('commit', sha !== '', isDenied));
    if (made)
      recordCommit(state, log, {
        ...{ sha, at: e.ts, callId, folder: work.folders?.commit },
        ...(kind ? { kind } : {}),
        ...(branch && !NO_BRANCH.test(branch) ? { branch } : {}),
      });
    else if (work.commit && made === undefined) keepUnsure('commit');
  }
  if (isNew(git.pushes)) {
    const pushed = op?.push ?? pushedIn(output);
    const isDenied = NOT_PUSHED.test(output);
    const made = op?.push || (work.push && wasMade('push', pushed !== undefined, isDenied));
    const folder = work.folders?.push;
    if (made) putAtItsTime(git.pushes, { branch: pushed?.branch, at: e.ts, callId, folder });
    else if (work.push && made === undefined) keepUnsure('push');
  }
}

function recordCommit(state: RunState, log: ChangeLog, commit: Commit): void {
  const { git } = state;
  const { sha, kind, at } = commit;
  const otherFolder = ({ folder }: Commit) => (isElsewhere(state, folder) ? folder : undefined);
  // An amended commit takes the place of the one before it in the same project.
  if (/^amend/.test(kind ?? '')) {
    const before = git.commits.findLastIndex(
      (one) => one.at <= at && otherFolder(one) === otherFolder(commit),
    );
    if (before >= 0) git.commits.splice(before, 1);
  }
  putAtItsTime(git.commits, commit);
  if (sha && git.commits.findLast((one) => otherFolder(one) === undefined) === commit)
    git.head = sha;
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
  const known = takeInRuns(state);
  if (verification.outcome === 'fail' || verification.outcome === 'partial') {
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
  } else if (verification.outcome === 'pass')
    for (const issue of takeAnswered(known, verification)) issue.resolvedSeq = e.seq;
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
    const refused = e.cause === 'rejected' || e.cause === 'denied';
    recordGitWork(state, a, e, log, e.errorExcerpt, refused ? 'refused' : failedEventVerdict(e));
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
