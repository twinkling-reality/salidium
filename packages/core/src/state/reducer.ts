import {
  makeEventId,
  type PlanItem,
  type SemanticChange,
  type StoredEvent,
  type StoredEventOf,
  type ToolInput,
  type ToolResult,
} from '@salidium/protocol';
import { extractClaims, headlineOf } from '../claims/classifyAgentMessage.ts';
import { canBeHelperFolder, isOwnText } from '../redaction/ownSessions.ts';
import { commandWrites } from '../shell/commandWrites.ts';
import { readCommand } from '../verification/classifyCommand.ts';
import { deriveMcpVerification, deriveVerifications } from '../verification/deriveVerification.ts';
import { askedWords, basename, ChangeLog, clip, shortSha, unnumbered } from './changeLog.ts';
import { applyCommandWrites, markShared } from './commandWrites.ts';
import { deriveStatus } from './deriveStatus.ts';
import { noteEdit } from './editOrder.ts';
import {
  absorbed,
  callFidelity,
  commandVerdict,
  completionFidelity,
  failedEventVerdict,
  failureFidelity,
  maxTs,
  msBetween,
  rememberEventId,
  terminalVerdictsConflict,
} from './fidelity.ts';
import {
  applyFileChange,
  changeVerb,
  inferKindFromResult,
  markRemovedUnknown,
  trimResultForState,
} from './fileChanges.ts';
import { ownEntry, setEntry } from './keyedRecord.ts';
import { applyReviewRulesAfterEvent } from './reviewRules.ts';
import type { Activity, Asked, Claim, RunState, SubagentState, Turn } from './runState.ts';
import { judgeTurnsAgain } from './settledTurns.ts';
import { onSubagentEnded } from './subagentEnds.ts';
import {
  markSourceConflict,
  onCommandCompleted,
  recordToolFailure,
  recordVerification,
} from './verificationReducer.ts';
import {
  agentMovedOn,
  onNotification,
  onPermissionRequested,
  startWaiting,
  stopWaiting,
} from './waiting.ts';
import { beginsAlike, wayOf } from './ways.ts';

export { describeVerification } from './verificationReducer.ts';

const OWN_RECORDS: ReadonlySet<StoredEvent['kind']> = new Set([
  'ingest.warning',
  'salidium.explanation',
  'file.located',
  'git.snapshot',
]);

/**
 * Folds one stored event into the run state, mutating it in place, and returns the semantic
 * changes the event caused. Deterministic: same events in the same order -> same state and
 * same changes. No wall clock, no I/O.
 */
export function applyEvent(state: RunState, event: StoredEvent): SemanticChange[] {
  if (event.seq <= state.latestSeq) return []; // already applied (idempotent replay)
  const log = new ChangeLog(state.sessionId, event);
  state.latestSeq = event.seq;
  state.revision += 1;
  // Salidium's own records carry the time it wrote them, which says nothing about the agent.
  if (!OWN_RECORDS.has(event.kind)) state.lastEventAt = maxTs(state.lastEventAt, event.ts);
  if (
    event.kind === 'session.started' ||
    event.kind === 'turn.started' ||
    event.kind === 'tool.called'
  ) {
    state.lastWorkAt = maxTs(state.lastWorkAt, event.ts);
    // Work after the end is a resumed session. A line of the ended one that is read late is not.
    if (state.endedAt && event.ts > state.endedAt) state.endedAt = undefined;
  }
  if (event.redactions) state.counters.redactions += event.redactions;
  if (absorbed(state, event)) return log.changes;
  if (event.kind.startsWith('session.') || event.kind.startsWith('turn.')) judgeTurnsAgain(state);

  switch (event.kind) {
    case 'session.started':
      onSessionStarted(state, event, log);
      break;
    case 'session.updated':
      if (event.model) state.model = event.model;
      if (event.title) state.title = event.title;
      if (event.gitBranch) {
        state.gitBranch = event.gitBranch;
        if (state.worktree) state.worktree.branch = event.gitBranch;
      }
      if (event.cwd) state.cwd = event.cwd;
      break;
    case 'session.ended':
      if (state.lastWorkAt && event.ts < state.lastWorkAt) break;
      state.endedAt = event.ts;
      stopWaiting(state, () => true);
      endRunningCalls(state, event.ts, () => true);
      log.add('status', 'Session ended', 'observed');
      break;
    case 'turn.started':
      onTurnStarted(state, event, log);
      break;
    case 'turn.ended':
      onTurnEnded(state, event, log);
      break;
    case 'agent.message':
      onAgentMessage(state, event, log);
      break;
    case 'agent.thinking':
      break;
    case 'agent.usage':
      onAgentUsage(state, event);
      break;
    case 'tool.called':
      onToolCalled(state, event, log);
      break;
    case 'tool.completed':
      onToolCompleted(state, event, log);
      break;
    case 'tool.failed':
      onToolFailed(state, event, log);
      break;
    case 'subagent.started':
      onSubagentStarted(state, event, log);
      break;
    case 'subagent.ended':
      onSubagentEnded(state, subagentFor(state, event.subagentId, event), event, log);
      break;
    case 'plan.updated':
      onPlanUpdated(state, event, log);
      break;
    case 'compaction': {
      // The hook and the transcript both report it, up to a minute apart and in either order.
      const at = Date.parse(event.ts);
      const known = (state.compactedAt ?? []).some((t) => Math.abs(at - Date.parse(t)) < 60_000);
      if (known) break;
      state.compactedAt = [...(state.compactedAt ?? []), event.ts];
      state.counters.compactions += 1;
      log.add('status', 'Context compacted', 'observed');
      break;
    }
    case 'permission.requested':
      onPermissionRequested(state, event);
      break;
    case 'notification':
      onNotification(state, event);
      break;
    case 'git.snapshot':
      onGitSnapshot(state, event, log);
      break;
    case 'file.located': {
      if (Array.isArray(event.files)) {
        for (const file of event.files) {
          setEntry(state.fileLocations, file.path, file.repository);
          if (file.repository?.root && file.repository?.mainRoot) {
            const root = file.repository.root;
            const mainRoot = file.repository.mainRoot;
            state.worktree = {
              root,
              mainRoot,
              name: root.split(/[\\/]/).filter(Boolean).pop() ?? root,
              branch: state.gitBranch,
            };
          }
        }
      }
      if (event.shared) markShared(state, event.shared.callId, event.shared.paths);
      const rawLocated = event as unknown as {
        payload?: { root?: string; mainRoot?: string };
        root?: string;
        mainRoot?: string;
      };
      const locatedPayload = rawLocated.payload ?? rawLocated;
      if (locatedPayload.root && locatedPayload.mainRoot) {
        state.worktree = {
          root: locatedPayload.root,
          mainRoot: locatedPayload.mainRoot,
          name: locatedPayload.root.split(/[\\/]/).filter(Boolean).pop() ?? locatedPayload.root,
          branch: state.gitBranch,
        };
      }
      break;
    }
    case 'ingest.warning':
      state.counters.ingestWarnings += 1;
      break;
    case 'salidium.explanation':
      state.explained = {
        basedOnSeq: event.basedOnSeq,
        model: event.model,
        at: event.ts,
        what: event.what,
        why: { ...event.why, lanes: event.why.lanes ?? [] },
        how: { ...event.how, root: event.how.root ?? null },
        approachChange: event.approachChange
          ? {
              ...event.approachChange,
              fromSteps: event.approachChange.fromSteps ?? [],
              toSteps: event.approachChange.toSteps ?? [],
            }
          : null,
        ...(event.canvasBlocks ? { canvasBlocks: event.canvasBlocks } : {}),
      };
      log.add('what', event.what.summary, 'explained', { model: event.model });
      break;
  }

  applyReviewRulesAfterEvent(state, event, log);
  const prevStatus = state.status;
  state.status = deriveStatus(state);
  if (state.status !== prevStatus) state.statusSince = event.ts;
  return log.changes;
}

const EXPLAINER_CWD = /\.salidium[/\\]explainer$/;

function onSessionStarted(state: RunState, e: StoredEventOf<'session.started'>, log: ChangeLog) {
  // One start in another folder makes it a person's session, whatever its prompt says.
  if (!canBeHelperFolder(e.cwd)) {
    state.ranElsewhere = true;
    if (state.internal) state.internal = false;
  } else if (EXPLAINER_CWD.test(e.cwd) && !state.ranElsewhere) state.internal = true;
  const resumed = e.reason === 'resume';
  if (!state.startedAt || !resumed) state.startedAt = state.startedAt ?? e.ts;
  if (e.cwd) state.cwd = e.cwd;
  if (e.model) state.model = e.model;
  if (e.entrypoint) state.entrypoint = e.entrypoint;
  if (e.gitBranch) {
    state.gitBranch = e.gitBranch;
    if (state.worktree) state.worktree.branch = e.gitBranch;
  }
  if (e.title) state.title = e.title;
  if (e.transcriptPath) state.transcriptPath = e.transcriptPath;
  if (e.reason === 'compact' || e.reason === 'clear') return;
  // Who asked before the program was closed does not ask any more.
  if (e.reason) stopWaiting(state, (wait) => wait.since < e.ts);
  const where = basename(state.cwd || '') || state.cwd;
  if (resumed) {
    log.add('status', `Session resumed in ${where}`, 'observed', {
      model: state.model,
      reason: e.reason,
    });
  } else if (!state.startLogged) {
    state.startLogged = true;
    log.add('status', `Session started in ${where}`, 'observed', {
      model: state.model,
      reason: e.reason,
    });
  }
}

function currentTurn(state: RunState): Turn | undefined {
  const t = state.turns[state.turns.length - 1];
  return t && !t.endedAt ? t : undefined;
}

function turnFor(state: RunState, event: StoredEvent): Turn | undefined {
  if (event.turnId) {
    const found = state.turns.find((t) => t.id === event.turnId);
    if (found) return found;
    return openTurn(state, event.turnId, '', event.ts, event.seq);
  }
  const byTime = state.turns.find(
    (t) => t.startedAt <= event.ts && (!t.endedAt || event.ts <= t.endedAt),
  );
  return byTime ?? currentTurn(state) ?? state.turns[state.turns.length - 1];
}

function openTurn(state: RunState, id: string, prompt: string, ts: string, seq: number): Turn {
  judgeTurnsAgain(state);
  const open = currentTurn(state);
  if (open && open.id !== id && open.activityIds.length === 0 && open.prompt === '') {
    open.id = id;
    open.prompt = prompt;
    return open;
  }
  // A turn that is read late belongs before the ones that began after it, and ends none of them.
  if (open && open.id !== id && ts >= open.startedAt) closeTurn(open, ts, seq, 'interrupted', true);
  const turn: Turn = {
    id,
    index: state.turns.length,
    prompt,
    startedAt: ts,
    activityIds: [],
    filesTouched: [],
    verificationIds: [],
    startSeq: seq,
  };
  state.turns.push(turn);
  orderTurns(state);
  const next = state.turns[turn.index + 1];
  if (next) closeTurn(turn, next.startedAt, seq, 'interrupted', true);
  state.counters.turns = state.turns.length;
  return turn;
}

const byStart = (a: { startedAt: string }, b: { startedAt: string }) =>
  a.startedAt < b.startedAt ? -1 : a.startedAt > b.startedAt ? 1 : 0;

/** Turns in the order they began. Nearly always they are already. */
function orderTurns(state: RunState): void {
  const { turns } = state;
  if (turns.every((turn, i) => i === 0 || (turns[i - 1]?.startedAt ?? '') <= turn.startedAt))
    return;
  turns.sort(byStart);
  for (const [index, turn] of turns.entries()) turn.index = index;
}

/** Calls whose result nobody will report any more. */
function endRunningCalls(state: RunState, ts: string, ends: (a: Activity) => boolean): void {
  state.running = state.running.filter((id) => {
    const a = ownEntry(state.activities, id);
    if (!a || !ends(a)) return Boolean(a);
    a.status = 'unknown';
    a.endedAt = ts;
    return false;
  });
}

function closeTurn(
  turn: Turn,
  ts: string,
  seq: number,
  outcome: Turn['outcome'],
  inferred = false,
) {
  if (turn.endedAt) return;
  turn.endedAt = ts;
  turn.endSeq = seq;
  turn.outcome = outcome;
  turn.endInferred = inferred;
}

function onTurnStarted(state: RunState, e: StoredEventOf<'turn.started'>, log: ChangeLog) {
  if (state.turns.every((t) => !t.prompt) && isOwnText(e.prompt))
    state.internal = !state.ranElsewhere;
  const id = e.turnId ?? `turn-${state.turns.length + 1}`;
  let turn = state.turns.find((t) => t.id === id) ?? holderOf(state, e);
  if (turn?.prompt) {
    addPrompt(state, turn, e, log);
    return;
  }
  if (turn) {
    turn.prompt = e.prompt;
    turn.startedAt = e.ts;
    turn.startSeq = e.seq;
    orderTurns(state);
  } else turn = openTurn(state, id, e.prompt, e.ts, e.seq);
  turn.askedBy = [wayOf(e)];
  if (wayOf(e) === 'record') wasNotAdded(state.turns[turn.index - 1], e.prompt);
  personAnswered(state, e.ts);
  const head = headlineOf(e.prompt, 140);
  log.add('why', head ? `Asked: ${head}` : 'New request', 'reported', {
    author: 'user',
    turn: turn.index,
  });
}

/**
 * The turn that has the work of this request already. All that a forked session copied has one prompt
 * id, and version 0.9.0 took that for one turn and lost all but its first request. When its store gets
 * them back, their work stays where it is.
 */
const holderOf = (state: RunState, e: StoredEventOf<'turn.started'>) =>
  state.turns.find(
    (t) =>
      t.startedAt <= e.ts &&
      e.id.startsWith(makeEventId(e.sessionId, 'turn', t.id, 'start', '')) &&
      (e.ts < (t.endedAt ?? '') || workedAfter(state, t, e.ts)),
  );

/** A new prompt answers whatever the main agent asked before it. */
function personAnswered(state: RunState, ts: string): void {
  stopWaiting(state, (wait) => wait.agentId === undefined && wait.since <= ts);
}

/** Its two accounts can have other words: a long one is cut, and see `askedWords`. */
function isSameRequest(a: string, b: string): boolean {
  const [x, y] = [askedWords(a), askedWords(b)];
  return x === y || beginsAlike(x, y);
}

/**
 * One more account of what the person said in this turn: the second of a message that the other way
 * told, or a message that was sent while the agent was already working.
 */
function addPrompt(
  state: RunState,
  turn: Turn,
  e: StoredEventOf<'turn.started'>,
  log: ChangeLog,
): void {
  const text = e.prompt.trim();
  const way = wayOf(e);
  // In a copy of a session all requests can have one turn. The agent begins with the next of them.
  if (way === 'record') goOn(state, turn, e.ts);
  const { prompt, startedAt, startSeq, askedBy = [] } = turn;
  const asked: Asked[] = [
    { text: prompt, at: startedAt, seq: startSeq, by: askedBy },
    ...(turn.added ?? []),
  ];
  const told = asked.find((one) => !one.by.includes(way) && isSameRequest(one.text, text));
  if (told) {
    told.by = [...told.by, way];
    if (way === 'record') told.at = e.ts;
  } else {
    // What Claude Code tells by a hook after the end of the turn is the next request: it waited for
    // stop hooks, and has the prompt id of the turn before. The record tells it with the right one.
    const isNext = way === 'hook' && turn.endedAt && e.source.provider === 'claude-code';
    if (!text || isNext) return;
    asked.push({ text, at: e.ts, seq: e.seq, by: [way] });
    personAnswered(state, e.ts);
    log.add('why', `Added: ${headlineOf(text, 140)}`, 'reported', {
      author: 'user',
      turn: turn.index,
    });
  }
  // The hook of an added message can be the first that is heard of the turn.
  asked.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  const [first, ...added] = asked;
  if (first) Object.assign(turn, { prompt: first.text, startedAt: first.at, askedBy: first.by });
  if (added.length > 0) turn.added = added;
  orderTurns(state);
}

/** Takes back what a hook added to a turn whose end was not known yet, when it was the next request. */
function wasNotAdded(before: Turn | undefined, prompt: string): void {
  const others = before?.added?.filter(
    ({ text, by }) => by.includes('record') || !isSameRequest(text, prompt),
  );
  if (!before || !others) return;
  if (others.length > 0) before.added = others;
  else delete before.added;
}

/** The agent went back to work on the newest turn, so it is not over. */
function goOn(state: RunState, turn: Turn, ts: string): void {
  if (state.turns.at(-1) !== turn || turn.isOver || turn.endInferred) return;
  if (turn.endedAt === undefined || ts <= turn.endedAt) return;
  turn.endedAt = undefined;
  turn.outcome = undefined;
}

/** The same account through two channels, or one that goes on where the other stopped. */
function sameAccount(a: string, b: string): boolean {
  const [x, y] = [a, b].map((text) => unnumbered(text).replace(/\s+/g, ' ').trim().slice(0, 1000));
  return x !== undefined && y !== undefined && (x.startsWith(y) || y.startsWith(x));
}

const workedAfter = (state: RunState, turn: Turn, ts: string) =>
  turn.activityIds.some((callId) => {
    const a = ownEntry(state.activities, callId);
    return a !== undefined && !a.agentId && a.startedAt > ts;
  });

function onTurnEnded(state: RunState, e: StoredEventOf<'turn.ended'>, log: ChangeLog) {
  let turn = e.turnId ? state.turns.find((t) => t.id === e.turnId) : currentTurn(state);
  if (!turn && e.turnId) {
    turn = openTurn(state, e.turnId, '', e.ts, e.seq);
  }
  if (!turn) return;
  const { id } = turn;
  // Codex writes one end of a turn, after all of its work. Each hook tells when it arrived, which can
  // be seconds after that.
  const isLast = e.source.channel === 'rollout';
  // The agent went back to work after this end, and that was read first.
  if (!turn.endedAt && !isLast && e.outcome === 'completed' && workedAfter(state, turn, e.ts))
    return;
  // Without new work it does not end well after a stop. A hook that says so arrived late.
  const staysSo = turn.isOver || (turn.outcome === 'interrupted' && !turn.endInferred);
  if (isLast) turn.isOver = true;
  // The agent went on after the first end: after an error, or sent back by a stop hook.
  const wentOn =
    turn.endedAt !== undefined &&
    e.outcome !== turn.outcome &&
    (isLast ||
      (!staysSo && (e.ts > turn.endedAt || (e.ts === turn.endedAt && e.outcome === 'completed'))));
  if (wentOn) state.issues = state.issues.filter((issue) => issue.id !== `turn-failed:${id}`);
  if (turn.endedAt && !turn.endInferred && !wentOn) {
    const before = turn.lastMessage;
    const same = !e.lastMessage || !before || sameAccount(e.lastMessage, before);
    // A stop hook can send the agent back to work: the last account counts, not the first.
    if (same || staysSo || (!isLast && e.ts <= turn.endedAt)) {
      if (same && (e.lastMessage?.length ?? 0) > (before?.length ?? 0) && e.lastMessage) {
        turn.lastMessage = e.lastMessage;
        recordClaim(state, e, e.lastMessage, 'final', log, turn);
      }
      const { endedAt } = turn;
      stopWaiting(
        state,
        (wait) => !wait.agentId && wait.kind !== 'question' && wait.since <= endedAt,
      );
      return;
    }
  }
  turn.endInferred = false;
  turn.endedAt = e.ts;
  turn.endSeq = e.seq;
  turn.outcome = e.outcome;
  turn.lastMessage = e.lastMessage ?? turn.lastMessage;
  turn.error = e.error;
  // While the main agent waits for a subagent it can be stopped, but it cannot end well.
  const stopped = e.outcome === 'completed' ? new Set([undefined]) : waitedFor(state);
  const busy = new Set([
    ...(state.waits ?? []).map((wait) => wait.agentId),
    ...state.running.map((callId) => ownEntry(state.activities, callId)?.agentId),
  ]);
  const goesOn = (agentId: string | undefined) => {
    const lane = agentId === undefined ? undefined : ownEntry(state.subagents, agentId);
    if (stopped.has(agentId) || lane?.endedAt) return false;
    // Of one that was sent on nobody may tell a start. Then only a request or a call shows it.
    return (lane && lane.background !== false) || busy.has(agentId);
  };
  if (state.turns.at(-1) === turn) stopWaiting(state, (wait) => !goesOn(wait.agentId));
  endRunningCalls(state, e.ts, (a) => a.turnId === turn.id && !goesOn(a.agentId));
  stopWaiting(
    state,
    (wait) =>
      wait.callId !== undefined && ownEntry(state.activities, wait.callId)?.endedAt !== undefined,
  );
  for (const lane of Object.values(state.subagents)) {
    if (lane.endedAt || lane.startedAt > e.ts || goesOn(lane.id)) continue;
    if (lane.returned || lane.startedAt >= turn.startedAt) lane.endedAt = e.ts;
  }

  if (e.outcome === 'failed') {
    state.issues.push({
      id: `turn-failed:${turn.id}`,
      kind: 'turnFailed',
      summary: e.error ?? 'Turn failed',
      seq: e.seq,
      ts: e.ts,
    });
    log.add('status', `Turn failed: ${clip(e.error ?? 'error', 120)}`, 'observed');
    return;
  }
  if (e.outcome === 'interrupted') {
    state.issues.push({
      id: `interrupted:${turn.id}`,
      kind: 'interrupted',
      summary: 'Turn interrupted',
      seq: e.seq,
      ts: e.ts,
    });
    log.add('status', 'Turn interrupted', 'observed');
    return;
  }
  const head = e.lastMessage ? headlineOf(e.lastMessage, 140) : '';
  log.add(
    'status',
    head ? `Turn complete: ${head}` : 'Turn complete',
    head ? 'reported' : 'observed',
    { turn: turn.index },
  );
  if (e.lastMessage) recordClaim(state, e, e.lastMessage, 'final', log, turn);
}

function onAgentMessage(state: RunState, e: StoredEventOf<'agent.message'>, log: ChangeLog) {
  const text = e.text.trim();
  if (!text) return;
  const turn = turnFor(state, e);
  const phase = e.phase ?? 'commentary';
  if (turn && !e.agentId) {
    turn.headline ??= headlineOf(text, 140);
    turn.latest = headlineOf(text, 300);
  }
  recordClaim(state, e, text, phase, log, turn);
}

interface KnownClaims {
  list: readonly Claim[];
  read: number;
  /** The first claim with these words in this turn. */
  byText: Map<string, Claim>;
  /** Turns in which the main agent said something. */
  spoken: Set<string | undefined>;
}

const knownClaims = new WeakMap<RunState, KnownClaims>();
const claimKey = (turnId: string | undefined, text: string) =>
  `${turnId ?? ''}\0${unnumbered(text)}`;

/** What was said so far. A long session has thousands of sentences, so each is read once. */
function claimsSoFar(state: RunState): KnownClaims {
  let known = knownClaims.get(state);
  if (known?.list !== state.claims || known.read > state.claims.length) {
    known = { list: state.claims, read: 0, byText: new Map(), spoken: new Set() };
    knownClaims.set(state, known);
  }
  for (; known.read < state.claims.length; known.read++) {
    const claim = state.claims[known.read];
    if (!claim) continue;
    const key = claimKey(claim.turnId, claim.text);
    if (!known.byText.has(key)) known.byText.set(key, claim);
    if (!claim.agentId) known.spoken.add(claim.turnId);
  }
  return known;
}

function recordClaim(
  state: RunState,
  e: StoredEvent,
  text: string,
  phase: 'commentary' | 'final',
  log: ChangeLog,
  turn: Turn | undefined,
) {
  const extracted = extractClaims(text, phase);
  const isFirstOfTurn = turn !== undefined && !claimsSoFar(state).spoken.has(turn.id);
  for (const [i, part] of extracted.entries()) {
    const claim: Claim = {
      id: i === 0 ? e.id : `${e.id}::${i}`,
      eventId: e.id,
      seq: e.seq,
      ts: e.ts,
      turnId: turn?.id,
      agentId: e.agentId,
      kind: part.kind,
      text: part.text,
      confidence: part.confidence,
      rule: part.rule,
      phase,
      epistemic: 'reported',
    };
    const known = claimsSoFar(state).byText.get(claimKey(claim.turnId, claim.text));
    // The transcript has the last message twice: as it was said, and as the end of the turn.
    if (known && (phase !== 'final' || known.phase === 'final')) continue;
    if (known) {
      const wasSaid = known.kind === claim.kind;
      Object.assign(known, { phase, kind: claim.kind, rule: claim.rule });
      known.confidence = claim.confidence;
      if (wasSaid && claim.kind !== 'question' && claim.kind !== 'summary') continue;
    } else state.claims.push(claim);
    if (e.agentId) continue;

    switch (claim.kind) {
      case 'discovery':
        log.add('why', claim.text, 'reported', { claim: claim.kind, rule: claim.rule });
        break;
      case 'approach':
        log.add('how', claim.text, 'reported', { claim: claim.kind, rule: claim.rule });
        break;
      case 'verification':
        // Its word is no check, so it does not stand among the checks.
        log.add('status', `Agent says: ${claim.text}`, 'reported', {
          claim: claim.kind,
          rule: claim.rule,
        });
        break;
      case 'remaining':
        log.add('left', claim.text, 'reported', { claim: claim.kind, rule: claim.rule });
        break;
      case 'question':
        if (phase === 'final') {
          if (turn === undefined || state.turns.at(-1) === turn)
            startWaiting(state, {
              kind: 'question',
              since: e.ts,
              summary: claim.text,
              seq: e.seq,
              epistemic: 'reported',
            });
          log.add('review', `Agent asks: ${claim.text}`, 'reported', {
            claim: claim.kind,
            rule: claim.rule,
          });
        }
        break;
      case 'summary':
        if (phase === 'final') log.add('what', claim.text, 'reported', { claim: claim.kind });
        break;
      default:
        if (isFirstOfTurn && i === 0)
          log.add('status', claim.text, 'reported', { claim: claim.kind, rule: claim.rule });
    }
  }
}

function onAgentUsage(state: RunState, e: StoredEventOf<'agent.usage'>) {
  const u = state.usage;
  const lane = e.agentId ?? 'main';
  const prev = ownEntry(u.lastByLane, lane);
  if (prev?.messageId === e.messageId) {
    u.inputTokens -= prev.inputTokens;
    u.outputTokens -= prev.outputTokens;
    u.cacheReadTokens -= prev.cacheReadTokens;
    u.cacheWriteTokens -= prev.cacheWriteTokens;
  } else {
    u.messages += 1;
  }
  u.inputTokens += e.inputTokens;
  u.outputTokens += e.outputTokens;
  u.cacheReadTokens += e.cacheReadTokens;
  u.cacheWriteTokens += e.cacheWriteTokens;
  setEntry(u.lastByLane, lane, {
    messageId: e.messageId,
    inputTokens: e.inputTokens,
    outputTokens: e.outputTokens,
    cacheReadTokens: e.cacheReadTokens,
    cacheWriteTokens: e.cacheWriteTokens,
  });
}

/** The input as the state keeps it. A long command is cut, so what it checks and writes is read first. */
function keptInput(input: ToolInput, cwd: string): Pick<Activity, 'input' | 'reading' | 'writes'> {
  if (input.kind !== 'command') return { input };
  const found = commandWrites(input.command, input.cwd ?? (cwd || undefined));
  const writes = found.files.length + found.unread.length > 0 ? { writes: found } : {};
  if (input.command.length <= 1200) return { input, ...writes };
  return {
    input: { ...input, command: `${input.command.slice(0, 1200)}…` },
    reading: readCommand(input.command, input.cwd ?? (cwd || undefined), found),
    ...writes,
  };
}

function onToolCalled(state: RunState, e: StoredEventOf<'tool.called'>, log: ChangeLog) {
  const existing = ownEntry(state.activities, e.callId);
  if (existing) {
    upgradeLateToolCall(state, existing, e, log);
    return;
  }
  const turn = turnFor(state, e);
  const activity: Activity = {
    callId: e.callId,
    turnId: turn?.id,
    agentId: e.agentId,
    toolName: e.toolName,
    kind: e.input.kind,
    title: clip(e.title, 200),
    ...keptInput(e.input, state.cwd),
    inputMark: e.inputMark,
    startedAt: e.ts,
    ...(e.source.channel === 'hook' ? { beganAt: e.ts } : {}),
    status: 'running',
    isError: false,
    seqCalled: e.seq,
    callFidelity: callFidelity(e),
    eventIds: [e.id],
  };
  setEntry(state.activities, e.callId, activity);
  state.activityOrder.push(e.callId);
  state.running.push(e.callId);
  state.counters.toolCalls += 1;
  if (e.input.kind === 'command') state.counters.commands += 1;
  turn?.activityIds.push(e.callId);
  const lane = e.agentId ? ownEntry(state.subagents, e.agentId) : undefined;
  if (lane) {
    lane.toolCalls += 1;
    if (lane.endedAt && e.ts > lane.endedAt) lane.endedAt = undefined;
  } else if (!e.agentId && turn?.isOver && turn.endedAt) {
    // Its hook was late. The call began before that end, and nobody has to tell its result any more.
    if (e.ts > turn.endedAt) activity.startedAt = turn.endedAt;
    endRunningCalls(state, turn.endedAt, (a) => a === activity);
  } else if (turn && !e.agentId) goOn(state, turn, e.ts);
  agentMovedOn(state, e.agentId, e.callId, e.ts);

  if (e.input.kind === 'question') {
    const q = e.input.questions[0] ?? 'question';
    startWaiting(state, {
      kind: 'question',
      since: e.ts,
      summary: q,
      seq: e.seq,
      epistemic: 'observed',
      callId: e.callId,
      ...(e.agentId ? { agentId: e.agentId } : {}),
    });
  }
}

/** Fills a result/failure-only placeholder when its earlier call record arrives later. */
function upgradeLateToolCall(
  state: RunState,
  a: Activity,
  e: StoredEventOf<'tool.called'>,
  log: ChangeLog,
): void {
  const resultOnlyPlaceholder = a.input.kind === 'other' && a.seqCompleted !== undefined;
  const candidateFidelity = callFidelity(e);
  rememberEventId(a, e.id);
  if (a.status === 'running') a.inputMark ??= e.inputMark;
  if (e.source.channel === 'hook') a.beganAt ??= e.ts;
  if (a.input.kind !== 'other' && candidateFidelity <= (a.callFidelity ?? -1)) return;
  const previousInputKind = a.input.kind;
  const previousTurn = a.turnId ? state.turns.find((t) => t.id === a.turnId) : undefined;
  const turn = turnFor(state, e);
  if (previousTurn && turn && previousTurn.id !== turn.id)
    previousTurn.activityIds = previousTurn.activityIds.filter((id) => id !== a.callId);
  if (turn && !turn.activityIds.includes(a.callId)) turn.activityIds.push(a.callId);
  a.turnId = turn?.id ?? a.turnId;
  a.agentId = e.agentId ?? a.agentId;
  a.toolName = e.toolName;
  a.kind = e.input.kind;
  a.title = clip(e.title, 200);
  Object.assign(a, keptInput(e.input, state.cwd));
  a.startedAt = e.ts;
  if (!a.resultDurationExplicit && a.endedAt) a.durationMs = msBetween(e.ts, a.endedAt);
  a.seqCalled = e.seq;
  a.callFidelity = candidateFidelity;
  if (previousInputKind !== 'command' && e.input.kind === 'command') state.counters.commands += 1;
  if (previousInputKind === 'command' && e.input.kind !== 'command') state.counters.commands -= 1;
  const lane = e.agentId ? ownEntry(state.subagents, e.agentId) : undefined;
  if (lane && resultOnlyPlaceholder) lane.toolCalls += 1;
  if (e.input.kind === 'mcp' && a.status !== 'running' && previousInputKind !== 'mcp') {
    const verification = deriveMcpVerification(
      a,
      a.seqCompleted ?? e.seq,
      Object.keys(state.files),
    );
    if (verification) {
      recordVerification(state, a, verification, e, log, turn);
    }
    return;
  }
  if (e.input.kind !== 'command' || a.status === 'running' || previousInputKind === 'command')
    return;

  // The result was read first and keeps its own time: what the command changed, it changed by then.
  const ts = a.endedAt ?? e.ts;
  if (a.result?.kind === 'command') {
    const completion = {
      ...e,
      ts,
      id: a.eventIds.find((id) => id !== e.id) ?? e.id,
      kind: 'tool.completed',
      callId: a.callId,
      toolName: a.toolName,
      result: a.result,
      isError: a.isError,
      durationMs: a.durationMs,
    } as StoredEventOf<'tool.completed'>;
    onCommandCompleted(state, a, completion, log, turn);
    a.result = trimResultForState(a.result);
    return;
  }

  if (a.isError && a.status === 'failed') {
    for (let i = state.issues.length - 1; i >= 0; i--)
      if (state.issues[i]?.callId === a.callId && state.issues[i]?.kind === 'toolError')
        state.issues.splice(i, 1);
    const failure = {
      ...e,
      ts,
      id: a.eventIds.find((id) => id !== e.id) ?? e.id,
      kind: 'tool.failed',
      callId: a.callId,
      toolName: a.toolName,
      errorExcerpt: a.errorExcerpt ?? '',
      cause: a.failureCause ?? 'error',
      exit: a.exit,
      interrupted: a.failureCause === 'interrupted' || undefined,
      durationMs: a.durationMs,
    } as StoredEventOf<'tool.failed'>;
    recordToolFailure(state, a, failure, log);
  }
}

type SubagentResult = Extract<ToolResult, { kind: 'subagent' }>;

/** The record of a subagent, whichever file names it first. */
function subagentFor(state: RunState, id: string, e: StoredEvent): SubagentState {
  const known = ownEntry(state.subagents, id);
  if (known) return known;
  const lane: SubagentState = { id, startedAt: e.ts, toolCalls: 0, eventId: e.id };
  for (const a of Object.values(state.activities)) if (a.agentId === id) lane.toolCalls += 1;
  setEntry(state.subagents, id, lane);
  return lane;
}

function onSubagentStarted(
  state: RunState,
  e: StoredEventOf<'subagent.started'>,
  log: ChangeLog,
): void {
  const known = ownEntry(state.subagents, e.subagentId);
  const lane = subagentFor(state, e.subagentId, e);
  const { startedBy = [] } = lane;
  const by = wayOf(e);
  const isAfterEnd = known?.endedAt !== undefined && e.ts > known.endedAt;
  lane.startedBy = startedBy.includes(by) ? startedBy : [...startedBy, by];
  if (e.ts < lane.startedAt) lane.startedAt = e.ts;
  // A hook tells when it arrived, so its first start can seem to come after a short run.
  if (by === 'hook' ? startedBy.includes(by) : isAfterEnd) {
    lane.sentOnAt = maxTs(lane.sentOnAt, e.ts);
    lane.background = true;
    if (!isAfterEnd) return;
    lane.endedAt = undefined;
    log.add('how', `Subagent works again: ${lane.description ?? lane.id}`, 'observed');
    return;
  }
  lane.agentType = e.agentType ?? lane.agentType;
  lane.description = e.description ?? lane.description;
  // The result of its call was read first, or the other way told the start. This one adds to it and
  // does not reopen it.
  if (known?.returned || startedBy.length > 0) return;
  if (isAfterEnd) lane.endedAt = undefined;
  // Its call failed or was stopped, which was read first.
  const stopped = Object.values(state.activities).find(
    (a) => a.kind === 'subagent' && startedDuring(lane, a) && isStopped(a),
  );
  if (stopped) lane.endedAt = stopped.endedAt;
  log.add(
    'how',
    `Delegated to ${lane.agentType ?? 'subagent'}: ${lane.description ?? e.subagentId}`,
    'observed',
  );
}

/** A call whose hook is missing, where those of others were read, was written and never began. */
const hasBegun = (state: RunState, a: Activity) =>
  a.beganAt !== undefined || !Object.values(state.activities).some((other) => other.beganAt);

const isStopped = (a: Activity) => a.isError || a.failureCause !== undefined;

/** Hooks that began together are read in any order. */
const TOGETHER_MS = 200;

function startedDuring(lane: SubagentState, call: Activity): boolean {
  const began = call.beganAt ? Date.parse(call.beganAt) - TOGETHER_MS : Date.parse(call.startedAt);
  const type = call.input.kind === 'subagent' ? call.input.agentType : undefined;
  return (
    (!type || !lane.agentType || lane.agentType === type) &&
    Date.parse(lane.startedAt) >= began &&
    (call.endedAt === undefined || lane.startedAt <= call.endedAt)
  );
}

/** A subagent call that failed or was stopped names no subagent. One that began during it is it. */
function onSubagentStopped(state: RunState, a: Activity): void {
  if (!hasBegun(state, a)) return;
  const during = Object.values(state.subagents).filter(
    (lane) => !lane.endedAt && !lane.returned && startedDuring(lane, a),
  );
  if (during.length === 1 && during[0]) during[0].endedAt = a.endedAt;
}

/**
 * The main agent, the subagents it waited for, and those that one of these waited for. The call of
 * a subagent names it only when it comes back. Until then it is the first that began after the call.
 */
function waitedFor(state: RunState): Set<string | undefined> {
  const waited = new Set<string | undefined>([undefined]);
  const lanes = Object.values(state.subagents)
    .filter((lane) => !lane.returned)
    .sort(byStart);
  const calls = Object.values(state.activities).filter(
    (a) => a.kind === 'subagent' && (!a.endedAt || isStopped(a)) && hasBegun(state, a),
  );
  for (const call of calls.sort(byStart)) {
    const at = lanes.findIndex((lane) => startedDuring(lane, call));
    const [lane] = at < 0 ? [] : lanes.splice(at, 1);
    const beside = call.input.kind === 'subagent' && call.input.background;
    if (lane && !beside && waited.has(call.agentId)) waited.add(lane.id);
  }
  return waited;
}

/** The call that started a subagent came back: with its report, or only with "started". */
function onSubagentResult(
  state: RunState,
  a: Activity,
  result: SubagentResult,
  e: StoredEvent,
): void {
  if (!result.agentId) return;
  const lane = subagentFor(state, result.agentId, e);
  if (a.startedAt < lane.startedAt) lane.startedAt = a.startedAt;
  lane.returned = true;
  if (a.input.kind === 'subagent') {
    lane.description ??= a.input.description;
    lane.agentType ??= a.input.agentType;
  }
  // A program can also send one on with a second call.
  if (lane.endedAt !== undefined && a.startedAt > lane.endedAt)
    Object.assign(lane, { sentOnAt: a.startedAt, endedAt: undefined });
  if (result.status === 'launched') {
    lane.background = true;
    return;
  }
  // It was sent on before this was read.
  if (lane.sentOnAt !== undefined && lane.sentOnAt > e.ts) return;
  lane.background = false;
  const { summaryExcerpt: report } = result;
  // What ends it brings the newest report.
  lane.lastMessage = lane.endedAt ? (lane.lastMessage ?? report) : (report ?? lane.lastMessage);
  lane.endedAt = lane.endedAt ?? e.ts;
  // So the record tells an end that the main agent waited for.
  for (const end of lane.ends ?? []) end.by = ['hook', 'record'];
}

function completeActivity(state: RunState, callId: string, e: StoredEvent): Activity | undefined {
  const a = ownEntry(state.activities, callId);
  if (!a) return undefined;
  if (a.status !== 'running') return a;
  a.endedAt = e.ts;
  a.seqCompleted = e.seq;
  a.inputMark = undefined;
  rememberEventId(a, e.id);
  state.running = state.running.filter((id) => id !== callId);
  agentMovedOn(state, a.agentId, a.callId, e.ts);
  return a;
}

/** A call its turn left unfinished, whose result arrives after all: take it like any other. */
function awaitResult(state: RunState, a: Activity): void {
  if (a.status !== 'unknown' || a.seqCompleted !== undefined || a.sourceConflict) return;
  a.status = 'running';
  a.endedAt = undefined;
  state.running.push(a.callId);
}

function onToolCompleted(state: RunState, e: StoredEventOf<'tool.completed'>, log: ChangeLog) {
  let a = ownEntry(state.activities, e.callId);
  if (!a) {
    const turn = turnFor(state, e);
    a = {
      callId: e.callId,
      turnId: turn?.id,
      agentId: e.agentId,
      toolName: e.toolName,
      kind: inferKindFromResult(e),
      title: e.toolName,
      input: { kind: 'other', summary: e.toolName },
      startedAt: e.ts,
      status: 'running',
      isError: false,
      seqCalled: e.seq,
      callFidelity: 0,
      eventIds: [],
    };
    setEntry(state.activities, e.callId, a);
    state.activityOrder.push(e.callId);
    state.counters.toolCalls += 1;
    turn?.activityIds.push(e.callId);
    state.running.push(e.callId);
  }
  awaitResult(state, a);
  if (a.status !== 'running') {
    upgradeCompletedActivity(state, a, e, log);
    return;
  }
  completeActivity(state, e.callId, e);
  a.status = e.isError ? 'failed' : 'completed';
  a.isError = e.isError;
  a.result = e.result;
  a.resultFidelity = completionFidelity(e);
  a.resultDurationExplicit = e.durationMs !== undefined;
  a.durationMs = e.durationMs ?? a.durationMs ?? msBetween(a.startedAt, e.ts);
  if (e.result.kind === 'command') a.exit = e.result.exit;
  if (e.isError) state.counters.toolFailures += 1;

  const turn = a.turnId ? state.turns.find((t) => t.id === a.turnId) : undefined;

  switch (e.result.kind) {
    case 'fileChanges':
      for (const change of e.result.changes)
        applyFileChange(state, a, change, e, log, turn, { byTool: true });
      break;
    case 'command':
      onCommandCompleted(state, a, e, log, turn);
      break;
    case 'subagent':
      onSubagentResult(state, a, e.result, e);
      break;
    default:
      if (a.kind === 'mcp' || a.input.kind === 'mcp') {
        const verification = deriveMcpVerification(a, e.seq, Object.keys(state.files));
        if (verification) {
          recordVerification(state, a, verification, e, log, turn);
        }
      }
      break;
  }
  a.result =
    a.input.kind === 'other' && e.result.kind === 'command'
      ? e.result
      : trimResultForState(e.result);
}

function upgradeCompletedActivity(
  state: RunState,
  a: Activity,
  e: StoredEventOf<'tool.completed'>,
  log: ChangeLog,
) {
  if (a.sourceConflict) {
    rememberEventId(a, e.id);
    return;
  }
  const candidateFidelity = completionFidelity(e);
  rememberEventId(a, e.id);
  const turn = a.turnId ? state.turns.find((t) => t.id === a.turnId) : undefined;
  if (e.result.kind === 'command' && a.result?.kind === 'command') {
    const existingVerdict = commandVerdict(a.result.exit, a.isError);
    const incomingVerdict = commandVerdict(e.result.exit, e.isError);
    if (terminalVerdictsConflict(existingVerdict, incomingVerdict)) {
      markSourceConflict(state, a, e, log);
      return;
    }
    if (candidateFidelity <= (a.resultFidelity ?? -1)) return;
    a.exit = e.result.exit;
    a.isError = e.isError;
    a.status = e.isError ? 'failed' : 'completed';
    a.endedAt = e.ts;
    a.seqCompleted = e.seq;
    a.durationMs = e.durationMs ?? msBetween(a.startedAt, e.ts);
    a.resultDurationExplicit = e.durationMs !== undefined;
    a.resultFidelity = candidateFidelity;
    const full: Activity = { ...a, result: e.result, exit: e.result.exit };
    const previous = state.verifications.filter((v) => v.callId === a.callId);
    if (previous.length > 0) {
      judgeTurnsAgain(state);
      state.verifications = state.verifications.filter((v) => v.callId !== a.callId);
      if (turn)
        turn.verificationIds = turn.verificationIds.filter(
          (id) => !previous.some((v) => v.id === id),
        );
    }
    for (const verification of deriveVerifications(full, e.seq, state.cwd || undefined)) {
      const before = previous.find((v) => v.id === verification.id);
      const changed = before === undefined || before.outcome !== verification.outcome;
      recordVerification(state, a, verification, e, log, turn, changed);
    }
    // The better record can be the first with a list of the changed files, or with an exit code.
    // A list that an earlier record brought is not taken over a second time.
    const { changed } = a.result;
    if ((e.result.changed && !changed) || a.openWrites) {
      const result = changed ? { ...e.result, changed: undefined } : e.result;
      applyCommandWrites(state, a, { ...e, result }, log, turn);
    }
    a.result = trimResultForState(e.result);
    return;
  }
  if (e.result.kind === 'fileChanges' && a.result?.kind === 'fileChanges') {
    if (candidateFidelity <= (a.resultFidelity ?? -1)) return;
    judgeTurnsAgain(state);
    for (const change of e.result.changes) {
      const old = a.result.changes.find((c) => c.path === change.path);
      if (!old || (!old.applied && change.applied)) {
        // The better record says the patch went in after all.
        if (old)
          state.issues = state.issues.filter(
            (issue) => issue.callId !== a.callId || issue.kind !== 'patchFailed',
          );
        applyFileChange(state, a, change, e, log, turn, { byTool: true });
        continue;
      }
      const oldLines = old.linesAdded + old.linesRemoved;
      const newLines = change.linesAdded + change.linesRemoved;
      const file = ownEntry(state.files, change.path);
      if (!file) continue;
      file.linesAdded += change.linesAdded - old.linesAdded;
      file.linesRemoved += change.linesRemoved - old.linesRemoved;
      state.counters.linesAdded += change.linesAdded - old.linesAdded;
      state.counters.linesRemoved += change.linesRemoved - old.linesRemoved;
      file.lastHunks = change.hunks?.slice(0, 20);
      if (change.linesRemovedUnknown) markRemovedUnknown(state, file);
      file.lastChangedAt = e.ts;
      file.lastChangeSeq = e.seq;
      file.lastAgentId = e.agentId;
      noteEdit(state, file);
      if (oldLines === 0 && newLines > 0) {
        log.add(
          'what',
          `${changeVerb(change.change)} ${basename(change.path)} (+${change.linesAdded} −${change.linesRemoved})`,
          'observed',
          {
            path: change.path,
            change: change.change,
            linesAdded: change.linesAdded,
            linesRemoved: change.linesRemoved,
            agentId: e.agentId,
          },
        );
      }
    }
    a.endedAt = e.ts;
    a.seqCompleted = e.seq;
    a.durationMs = e.durationMs ?? msBetween(a.startedAt, e.ts);
    a.resultDurationExplicit = e.durationMs !== undefined;
    a.resultFidelity = candidateFidelity;
    a.isError = e.isError;
    a.status = e.isError ? 'failed' : 'completed';
    a.result = trimResultForState(e.result);
    return;
  }
  if (candidateFidelity <= (a.resultFidelity ?? -1)) return;
  a.endedAt = e.ts;
  a.seqCompleted = e.seq;
  a.durationMs = e.durationMs ?? msBetween(a.startedAt, e.ts);
  a.resultDurationExplicit = e.durationMs !== undefined;
  a.resultFidelity = candidateFidelity;
  a.isError = e.isError;
  a.status = e.isError ? 'failed' : 'completed';
  if (a.kind === 'mcp' || a.input.kind === 'mcp') {
    const full: Activity = { ...a, result: e.result };
    const previous = state.verifications.find((v) => v.callId === a.callId);
    if (previous) {
      judgeTurnsAgain(state);
      state.verifications = state.verifications.filter((v) => v !== previous);
      if (turn) turn.verificationIds = turn.verificationIds.filter((id) => id !== previous.id);
    }
    const verification = deriveMcpVerification(full, e.seq, Object.keys(state.files));
    if (verification) {
      const changed = previous === undefined || previous.outcome !== verification.outcome;
      recordVerification(state, a, verification, e, log, turn, changed);
    }
  }
  a.result = trimResultForState(e.result);
}

function onToolFailed(state: RunState, e: StoredEventOf<'tool.failed'>, log: ChangeLog) {
  onToolFailedInner(state, e, log);
  const a = ownEntry(state.activities, e.callId);
  if (a) {
    a.errorExcerpt = a.errorExcerpt === undefined ? undefined : clip(a.errorExcerpt, 400);
    if (a.result?.kind === 'command')
      a.result = { ...a.result, outputExcerpt: clip(a.result.outputExcerpt, 240) };
  }
}

function onToolFailedInner(state: RunState, e: StoredEventOf<'tool.failed'>, log: ChangeLog) {
  let a = ownEntry(state.activities, e.callId);
  if (!a) {
    const turn = turnFor(state, e);
    a = {
      callId: e.callId,
      turnId: turn?.id,
      agentId: e.agentId,
      toolName: e.toolName,
      kind: 'other',
      title: e.toolName,
      input: { kind: 'other', summary: e.toolName },
      startedAt: e.ts,
      status: 'running',
      isError: false,
      seqCalled: e.seq,
      callFidelity: 0,
      eventIds: [],
    };
    setEntry(state.activities, e.callId, a);
    state.activityOrder.push(e.callId);
    state.counters.toolCalls += 1;
    turn?.activityIds.push(e.callId);
    state.running.push(e.callId);
  }
  if (a.sourceConflict) {
    rememberEventId(a, e.id);
    return;
  }
  awaitResult(state, a);
  if (a.status !== 'running') {
    if (
      a.result?.kind === 'command' &&
      terminalVerdictsConflict(commandVerdict(a.result.exit, a.isError), failedEventVerdict(e))
    )
      markSourceConflict(state, a, e, log);
    else upgradeFailedActivity(state, a, e, log);
    return;
  }
  completeActivity(state, e.callId, e);
  a.status = 'failed';
  a.isError = true;
  a.errorExcerpt = e.errorExcerpt;
  a.failureCause = e.cause;
  a.resultFidelity = failureFidelity(e);
  a.resultDurationExplicit = e.durationMs !== undefined;
  a.durationMs = e.durationMs ?? msBetween(a.startedAt, e.ts);
  if (e.exit) a.exit = e.exit;
  if (a.kind === 'subagent') onSubagentStopped(state, a);
  if (e.cause === 'rejected' || e.cause === 'denied') {
    a.status = 'unknown';
    log.add(
      'review',
      `${e.cause === 'rejected' ? 'You rejected' : 'Denied'}: ${a.title}`,
      'observed',
      { cause: e.cause },
    );
    return;
  }
  state.counters.toolFailures += 1;
  recordToolFailure(state, a, e, log);
}

function upgradeFailedActivity(
  state: RunState,
  a: Activity,
  e: StoredEventOf<'tool.failed'>,
  log: ChangeLog,
): void {
  const candidateFidelity = failureFidelity(e);
  rememberEventId(a, e.id);
  if (candidateFidelity <= (a.resultFidelity ?? -1)) return;
  const evidenceIds = new Set(a.eventIds);
  const turn = a.turnId ? state.turns.find((candidate) => candidate.id === a.turnId) : undefined;
  judgeTurnsAgain(state);
  state.verifications = state.verifications.filter(
    (verification) => verification.callId !== a.callId,
  );
  if (turn) turn.verificationIds = turn.verificationIds.filter((id) => id !== a.callId);
  state.issues = state.issues.filter((issue) => issue.callId !== a.callId);
  state.review = state.review.filter(
    (item) =>
      !(item.rule === 'verification-failed' && item.refs.some((ref) => evidenceIds.has(ref))),
  );

  a.endedAt = e.ts;
  a.seqCompleted = e.seq;
  a.status = e.cause === 'rejected' || e.cause === 'denied' ? 'unknown' : 'failed';
  a.isError = true;
  a.errorExcerpt = e.errorExcerpt;
  a.failureCause = e.cause;
  a.exit = e.exit;
  a.result = undefined;
  a.durationMs = e.durationMs ?? msBetween(a.startedAt, e.ts);
  a.resultDurationExplicit = e.durationMs !== undefined;
  a.resultFidelity = candidateFidelity;
  recordToolFailure(state, a, e, log);
}

/** How far a plan is. Dropped steps are not done ones. */
export function planState(items: readonly PlanItem[]): string {
  const open = items.filter((i) => i.status === 'pending' || i.status === 'in_progress').length;
  const dropped = items.filter((i) => i.status === 'cancelled').length;
  if (open > 0) return `${open} of ${items.length} steps remaining`;
  if (dropped === 0) return 'All plan steps done';
  const done = items.length - dropped;
  return done === 0
    ? 'All plan steps were cancelled'
    : `${done} plan step${done === 1 ? '' : 's'} done, ${dropped} cancelled`;
}

function onPlanUpdated(state: RunState, e: StoredEventOf<'plan.updated'>, log: ChangeLog) {
  // Where a script of Codex sets them, the hook and the record have no name in common, and both tell
  // each list. An older one that is told later must not come back.
  if (e.mode === 'replace' && e.ts < (state.plan.updatedAt ?? '')) return;
  const before = state.plan.items;
  let items: PlanItem[];
  if (e.mode === 'replace') {
    items = e.items.map(({ statusKnown: _known, ...i }) => i);
  } else {
    const byId = new Map(before.map((i) => [i.id, { ...i }]));
    // The steps of an approved plan are only its text. Once the agent tracks tasks, those count.
    if (e.items.some((i) => !i.id.startsWith('plan:')))
      for (const id of byId.keys()) if (id.startsWith('plan:')) byId.delete(id);
    for (const { statusKnown, ...i } of e.items) {
      const prev = byId.get(i.id);
      byId.set(
        i.id,
        prev
          ? {
              ...prev,
              status: statusKnown === false ? prev.status : i.status,
              text: i.text || prev.text,
              activeForm: i.activeForm ?? prev.activeForm,
            }
          : { ...i },
      );
    }
    items = [...byId.values()].filter(
      (i) => i.status !== 'cancelled' || before.some((b) => b.id === i.id),
    );
  }
  state.plan = {
    items,
    updatedAt: e.ts,
    updatedSeq: e.seq,
    explanation: e.explanation ?? state.plan.explanation,
  };
  const done = items.filter((i) => i.status === 'completed').length;
  const inProgress = items.find((i) => i.status === 'in_progress');
  const pending = items.filter((i) => i.status === 'pending' || i.status === 'in_progress').length;
  const newlyDone = items.filter(
    (i) => i.status === 'completed' && before.find((b) => b.id === i.id)?.status !== 'completed',
  );
  const isNewPlan = before.length === 0 && items.length > 0;
  if (isNewPlan) {
    log.add(
      'how',
      `Plan: ${items.length} steps (${items
        .slice(0, 3)
        .map((i) => i.text)
        .join('; ')})`,
      'planned',
      { items: items.length },
    );
  }
  for (const d of newlyDone)
    log.add('left', `Done: ${d.text}`, 'reported', { itemId: d.id, done, total: items.length });
  if (
    inProgress &&
    (isNewPlan || before.find((b) => b.id === inProgress.id)?.status !== 'in_progress')
  ) {
    log.add('how', `Now: ${inProgress.activeForm ?? inProgress.text}`, 'planned', {
      itemId: inProgress.id,
    });
  }
  if (e.explanation) log.add('why', `Plan changed: ${e.explanation}`, 'reported');
  const changed = JSON.stringify(before) !== JSON.stringify(items);
  if (!isNewPlan && newlyDone.length === 0 && !inProgress && changed) {
    log.add('left', planState(items), 'planned', { pending, total: items.length });
  }
}

function commitOf(state: RunState, head: string) {
  return state.git.commits.find((c) => c.sha && (head.startsWith(c.sha) || c.sha.startsWith(head)));
}

function onGitSnapshot(state: RunState, e: StoredEventOf<'git.snapshot'>, log: ChangeLog) {
  const anchor = { root: e.repoRoot, head: e.head, branch: e.branch, at: e.ts };
  if (e.trigger === 'turn.ended' || e.trigger === 'commit') state.git.atTurnEnd = anchor;
  // A look at another repository says nothing about this session's branch and HEAD.
  if (state.repoRoot && e.repoRoot !== state.repoRoot && e.repoRoot !== state.worktree?.root) {
    const heads = state.git.otherHeads ?? {};
    state.git.otherHeads = heads;
    const before = ownEntry(heads, e.repoRoot);
    if (e.head) setEntry(heads, e.repoRoot, e.head);
    if (before && e.head && before !== e.head && !commitOf(state, e.head))
      log.add('what', `HEAD of ${basename(e.repoRoot)} moved to ${shortSha(e.head)}`, 'observed', {
        sha: e.head,
        branch: e.branch,
      });
    return;
  }
  const prevHead = state.git.head;
  state.git.head = e.head ?? state.git.head;
  state.git.branch = e.branch ?? state.git.branch;
  if (e.branch) {
    state.gitBranch = e.branch;
    if (state.worktree) state.worktree.branch = e.branch;
  }
  state.git.dirtyCount = e.dirty ? e.dirty.length + (e.dirtyTruncated ? 1 : 0) : undefined;
  if (e.dirty) {
    const paths = e.dirty.map((d) => d.path);
    if (e.trigger === 'session.started') state.git.dirtyAtStart ??= paths;
    const atStart = state.git.dirtyAtStart;
    if (atStart) state.git.newlyDirty = paths.filter((path) => !atStart.includes(path)).length;
  }
  state.git.snapshotAt = e.ts;
  if (!state.repoRoot) state.repoRoot = e.repoRoot;
  if (e.trigger === 'session.started' && !state.git.atStart) state.git.atStart = anchor;
  if (e.head && prevHead && e.head !== prevHead) {
    const known = commitOf(state, e.head);
    if (known) {
      if (known.sha.length < e.head.length) known.sha = e.head;
    } else {
      state.git.headMoves.push({ from: prevHead, to: e.head, at: e.ts });
      log.add('what', `HEAD moved to ${shortSha(e.head)}`, 'observed', {
        sha: e.head,
        branch: e.branch,
      });
    }
  }
}
