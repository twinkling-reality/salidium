import type { ExitStatus, StoredEvent } from '@salidium/protocol';
import { bearsOut, readCheckClaim } from '../claims/checkClaims.ts';
import { detectDestructiveCommand, detectGitWork } from '../verification/classifyCommand.ts';
import { beganAfter, compareRuns, ofTheFiles } from '../verification/judgeRuns.ts';
import {
  judgeSession,
  type SessionJudgment,
  sessionFailures,
} from '../verification/judgeSession.ts';
import type { ChangeLog } from './changeLog.ts';
import { clip } from './changeLog.ts';
import { endedWell } from './fidelity.ts';
import { groupOf } from './fileGroups.ts';
import { ownEntry } from './keyedRecord.ts';
import type {
  FileState,
  ReviewItem,
  ReviewSeverity,
  RunState,
  Turn,
  Verification,
} from './runState.ts';
import { isSettled, judgeTurnsAgain, markSettled } from './settledTurns.ts';
import { turnById } from './turns.ts';

/**
 * Deterministic rules that decide what a human should look at. Each rule owns a stable id
 * prefix so items are opened once and resolved when the condition clears. Rules never invent
 * facts: every item cites the events it was derived from.
 */

function open(
  state: RunState,
  event: StoredEvent,
  log: ChangeLog,
  item: Omit<ReviewItem, 'createdSeq' | 'createdAt' | 'refs' | 'epistemic' | 'summary'> & {
    refs?: string[];
    epistemic?: ReviewItem['epistemic'];
  },
): boolean {
  if (state.review.some((r) => r.id === item.id && r.resolvedSeq === undefined)) return false;
  // Composed here rather than at each rule, so the one-line form and the two fields a grouped
  // view reads cannot drift apart.
  const summary = item.instance ? `${item.label}: ${item.instance}` : item.label;
  state.review.push({
    ...item,
    summary,
    refs: item.refs ?? [event.id],
    createdSeq: event.seq,
    createdAt: event.ts,
    epistemic: item.epistemic ?? 'inferred',
  });
  if (!log.changes.some((c) => c.facet === 'review' && c.summary === clip(summary, 160))) {
    log.add('review', summary, item.epistemic ?? 'inferred', {
      rule: item.rule,
      severity: item.severity,
    });
  }
  return true;
}

function resolve(
  state: RunState,
  event: StoredEvent,
  predicate: (r: ReviewItem) => boolean,
): boolean {
  let any = false;
  for (const r of state.review)
    if (r.resolvedSeq === undefined && predicate(r)) {
      r.resolvedSeq = event.seq;
      any = true;
    }
  return any;
}

/**
 * Brings the items about failed checks and unchecked files in line with what the checks show. It runs
 * after every new result, so a result that arrives late is judged like one that came in time.
 */
function applyVerificationReview(state: RunState, event: StoredEvent, log: ChangeLog): void {
  // What an event brings stands last.
  if (!log.hasNewMarks && state.verifications.at(-1)?.seq !== event.seq) return;
  const stillFailing = new Set<string>();
  for (const v of sessionFailures(state)) {
    const id = `verification-failed:${v.method}`;
    // The newest failure of a kind speaks for the kind.
    if (stillFailing.has(id)) continue;
    stillFailing.add(id);
    const known = state.review.find((r) => r.id === id && r.resolvedSeq === undefined);
    const label = describeFailure(v);
    if (known) {
      if (v.seq === event.seq || known.label !== label) {
        known.label = label;
        known.summary = label;
        known.refs = [...new Set([...known.refs, event.id])].slice(-20);
        known.epistemic = v.outcomeEpistemic;
      }
      continue;
    }
    open(state, event, log, {
      id,
      rule: 'verification-failed',
      severity: 'high',
      label,
      epistemic: v.outcomeEpistemic,
    });
  }
  resolve(
    state,
    event,
    (r) =>
      (r.rule === 'verification-failed' && !stillFailing.has(r.id)) ||
      // Looked up only for an item that is open: a long session has many files and many results.
      (r.rule === 'changes-unverified' && unchecked(judgeSession(state)).length === 0),
  );
}

export function applyReviewRulesAfterEvent(
  state: RunState,
  event: StoredEvent,
  log: ChangeLog,
): void {
  // An item about waiting lives exactly as long as the wait it was opened for.
  resolve(
    state,
    event,
    (r) => r.rule.startsWith('waiting-') && !state.waits?.some((wait) => wait.seq === r.createdSeq),
  );
  switch (event.kind) {
    case 'permission.requested':
      if (!state.waits?.some((wait) => wait.seq === event.seq)) break;
      open(state, event, log, {
        id: `waiting:permission:${event.seq}`,
        rule: 'waiting-permission',
        severity: 'high',
        label: 'Asked for your permission',
        instance: event.summary,
        epistemic: 'observed',
      });
      break;
    case 'notification':
      if (state.waits?.some((wait) => wait.kind === 'input' && wait.seq === event.seq)) {
        open(state, event, log, {
          id: `waiting:input:${event.seq}`,
          rule: 'waiting-input',
          severity: 'high',
          label: 'Agent needs input',
          instance: clip(event.message, 120),
          epistemic: 'observed',
        });
      }
      break;
    case 'tool.called': {
      if (event.input.kind === 'question') {
        open(state, event, log, {
          id: `waiting:question:${event.callId}`,
          rule: 'waiting-question',
          severity: 'high',
          label: 'Asked you a question',
          instance: clip(event.input.questions[0] ?? 'a question', 120),
          epistemic: 'observed',
        });
      }
      if (event.input.kind === 'command') {
        const d = detectDestructiveCommand(event.input.command);
        if (d)
          open(state, event, log, {
            id: `destructive:${event.callId}`,
            rule: `destructive:${d.id}`,
            severity: d.id === 'sudo' ? 'info' : 'medium',
            label: d.summary,
            instance: clip(d.segment, 100),
            epistemic: 'observed',
          });
      }
      // A result can precede its call. In that case the late call is the event that finally names
      // the command and allows the reducer to derive a verification.
      applyVerificationReview(state, event, log);
      break;
    }
    case 'tool.completed':
    case 'tool.failed': {
      applyVerificationReview(state, event, log);
      if (event.kind === 'tool.completed' && event.result.kind === 'command' && !event.isError) {
        const reported = event.result.gitOperation?.push;
        const a = ownEntry(state.activities, event.callId);
        const said = () =>
          a?.input.kind === 'command' && (a.reading?.git ?? detectGitWork(a.input.command)).push;
        if (reported || said())
          open(state, event, log, {
            id: `push:${event.callId}`,
            rule: 'git-push',
            severity: 'low',
            label: reported?.branch ? `Pushed ${reported.branch}` : 'Pushed to remote',
            epistemic: reported ? 'observed' : 'inferred',
          });
      }
      // What a finished turn said is judged again when more of its work comes in.
      const known = ownEntry(state.activities, event.callId)?.turnId;
      const turn = turnById(state, known);
      if (turn?.endedAt && !isSettled(state, turn)) judgeEndedTurn(state, turn, event, log);
      break;
    }
    case 'turn.ended': {
      const turn = event.turnId ? turnById(state, event.turnId) : state.turns.at(-1);
      if (event.outcome === 'failed') {
        open(state, event, log, {
          id: `turn-failed:${turn?.id ?? event.seq}`,
          rule: 'turn-failed',
          severity: 'high',
          label: 'Turn failed',
          instance: clip(event.error ?? 'error', 120),
          epistemic: 'observed',
        });
      }
      if (event.outcome === 'completed')
        resolve(state, event, (r) => r.rule === 'turn-failed' && r.createdAt < event.ts);
      if (turn) judgeEndedTurn(state, turn, event, log);
      break;
    }
    case 'file.located': {
      // A file that turns out to be of another session asks for nothing, also when its turn is over.
      // It takes away and opens nothing, or it would judge work that a later turn is still at.
      const of = event.shared && ownEntry(state.activities, event.shared.callId)?.turnId;
      const turn = turnById(state, of);
      const asks = (r: ReviewItem) =>
        r.resolvedSeq === undefined &&
        (r.rule === 'changes-unverified' || r.id === `claim-without-evidence:${turn?.id}`);
      if (!turn?.endedAt || !state.review.some(asks)) break;
      if (unchecked(judgeSession(state)).every((file) => file.inferred))
        resolve(state, event, (r) => r.rule === 'changes-unverified');
      judgeEndedTurn(state, turn, event, log);
      break;
    }
    default:
      break;
  }
}

/** Files that no check passed for. A check that failed later has an item of its own. */
const unchecked = (judged: SessionJudgment) =>
  judged.uncovered.filter((file) => !judged.refuted.has(file.path));

/** What a finished turn leaves open: edits without a check, and words without a run behind them. */
function judgeEndedTurn(state: RunState, turn: Turn, event: StoredEvent, log: ChangeLog): void {
  const judged = judgeSession(state);
  const { lastPass, subsetPass } = judged;
  let changed = false;
  // What only words name opens nothing.
  const uncovered = unchecked(judged).filter((file) => !file.inferred);
  if (turn.filesTouched.length > 0 && uncovered.length > 0) {
    const severity: ReviewSeverity = lastPass ? 'low' : 'medium';
    const count = `${uncovered.length} file${uncovered.length === 1 ? '' : 's'}`;
    const label = subsetPass
      ? subsetPass.caveats.includes('scope-unknown')
        ? `${count} changed, and a script passed since whose coverage is not known`
        : `${count} changed, and only a part of the checks passed since`
      : !lastPass
        ? `${count} changed with no passing check observed`
        : uncovered.some((file) => !beganAfter(lastPass, file))
          ? `${count} changed since the last passing check`
          : `${count} changed that the last passing check did not cover`;
    const detail = uncovered
      .map((f) => f.path)
      .slice(0, 50)
      .join('\n');
    const known = state.review.find(
      (r) => r.rule === 'changes-unverified' && r.resolvedSeq === undefined,
    );
    if (known) {
      changed = known.label !== label || known.severity !== severity || known.detail !== detail;
      Object.assign(known, { label, summary: label, severity, detail });
    } else
      changed = open(state, event, log, {
        id: `changes-unverified:${event.seq}`,
        rule: 'changes-unverified',
        severity,
        label,
        detail,
      });
  }

  const id = `claim-without-evidence:${turn.id}`;
  const label = turn.lastMessage ? unprovenClaim(state, turn, turn.lastMessage) : undefined;
  if (label)
    changed =
      open(state, event, log, {
        id,
        rule: 'claim-without-evidence',
        severity: 'medium',
        label,
        detail: clip(turn.lastMessage ?? '', 300),
      }) || changed;
  // Settled when the run behind the words is found, or when a later full pass covers everything.
  const settled = judged.failures.length === 0 && uncovered.length === 0 ? lastPass : undefined;
  changed =
    resolve(
      state,
      event,
      (r) =>
        r.rule === 'claim-without-evidence' &&
        ((r.id === id && !label) || (settled !== undefined && settled.at > r.createdAt)),
    ) || changed;
  if (changed) judgeTurnsAgain(state);
  else markSettled(state, turn);
}

/** Why a run has no result that says for sure that it is no pass. */
const PASSED_NOTHING: ReadonlySet<string> = new Set([
  'not-started',
  'program-absent',
  'no-tests-ran',
  'failure-not-attributed',
]);

/** Why the agent's word that checks pass has nothing behind it, or undefined when it has. */
function unprovenClaim(state: RunState, turn: Turn, text: string): string | undefined {
  const claim = readCheckClaim(text);
  // Who reports failures is honest about them, whatever else passed.
  if (!claim.passes || claim.fails) return undefined;
  const what = claim.tests ? 'tests' : 'checks';
  const says = `Agent reports ${what} passing, but`;
  // A turn can be judged again when later ones have run more.
  const wasThere = (v: Verification) => !v.stale && v.seq <= (turn.endSeq ?? v.seq);
  const runs = ofTheFiles(state.verifications)
    .filter((v) => bearsOut(claim, v.method) && (v.turnId === turn.id || wasThere(v)))
    .sort(compareRuns);
  const passes = runs.filter((v) => v.outcome === 'pass');
  const full = passes.filter((v) => v.scope !== 'partial');
  const pass = (full.length > 0 ? full : passes).at(-1);
  const newest = runs.at(-1);
  // A run nobody saw end neither proves nor refutes it. The verdict says that it was not seen. But one
  // that never began, or whose command failed, passed nothing.
  const mayHavePassed =
    newest?.outcome === 'unknown' && !newest.caveats.some((one) => PASSED_NOTHING.has(one));
  if (mayHavePassed && newest.turnId === turn.id) return undefined;
  if (claim.partly && newest && newest.outcome !== 'pass') return undefined;
  if (!pass)
    return `${says} no passing ${claim.tests ? 'test run' : 'check'} was observed this turn`;
  if (newest && newest.outcome !== 'pass' && newest.outcome !== 'unknown')
    return `${says} the last observed ${claim.tests ? 'test run' : 'check'} failed`;
  const isJudged = (file: FileState) => !file.inferred && groupOf(state, file) === 'judged';
  const severalFiles = Object.values(state.files).filter(isJudged).length > 1;
  if (full.length === 0 && (severalFiles || (claim.tests && claim.all)))
    return pass.caveats.includes('scope-unknown')
      ? `${says} only a script whose coverage is not known was observed this turn`
      : `${says} only a partial ${claim.tests ? 'test' : 'check'} subset was observed this turn`;
  const editedAfter = turn.filesTouched.some((path) => {
    const file = ownEntry(state.files, path);
    return (
      file &&
      isJudged(file) &&
      !beganAfter(pass, file) &&
      file.lastChangedAt <= (turn.endedAt ?? '~')
    );
  });
  return editedAfter
    ? 'Agent reports checks passing, but files were edited after the last passing check'
    : undefined;
}

function describeFailure(v: {
  method: string;
  outcome: string;
  runner?: string;
  counts?: { failed?: number; total?: number };
  exit?: ExitStatus;
}): string {
  const runner = v.runner ? ` (${v.runner})` : '';
  if (v.outcome === 'partial')
    return `${v.method === 'test' ? 'Tests' : 'The check'} passed, but the ${endedWell(v) ? 'run' : 'command'} failed${runner}`;
  if (v.method === 'test') {
    if (v.counts?.failed)
      return `${v.counts.failed} test${v.counts.failed === 1 ? '' : 's'} failing${runner}`;
    return `Tests failing${runner}`;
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
  return `${label} failing${runner}${v.counts?.failed ? ` (${v.counts.failed} error${v.counts.failed === 1 ? '' : 's'})` : ''}`;
}
