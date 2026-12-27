import type {
  FileChange,
  PlanItem,
  SemanticChange,
  StoredEvent,
  StoredEventOf,
  ToolInput,
} from '@salidium/protocol';
import { extractClaims, headlineOf } from '../claims/classifyAgentMessage.ts';
import { canBeHelperFolder, isOwnText } from '../redaction/ownSessions.ts';
import { highestNumber, holdsHidden } from '../redaction/redactText.ts';
import { commandWrites } from '../shell/commandWrites.ts';
import { wholePath } from '../shell/nativePath.ts';
import { readCommand } from '../verification/classifyCommand.ts';
import { deriveMcpVerification, lostText } from '../verification/deriveVerification.ts';
import {
  type Account,
  type Answer,
  accountOf,
  addAccount,
  answersIn,
  hideInAccounts,
  isEndOf,
  messageAfter,
} from './accounts.ts';
import { followGit, recheckOtherSpans } from './aside.ts';
import { askedWords, basename, ChangeLog, clip, shortSha, unnumbered } from './changeLog.ts';
import { applyCommandWrites, markShared, ranInOtherFolder } from './commandWrites.ts';
import { deriveStatus } from './deriveStatus.ts';
import { hasRecordedFile, noteEdit, outdateRuns } from './editOrder.ts';
import {
  absorbed,
  callFidelity,
  commandVerdict,
  completionFidelity,
  failedEventVerdict,
  failureFidelity,
  isOwnRecord,
  maxTs,
  msBetween,
  rememberEventId,
  terminalVerdictsConflict,
} from './fidelity.ts';
import {
  applyFileChange,
  inferKindFromResult,
  isNameOnly,
  logChange,
  markRemovedUnknown,
  noteSkippedTests,
  tellChange,
  trimResultForState,
} from './fileChanges.ts';
import { readOnceMore } from './filesBack.ts';
import { recordGitWork } from './gitWork.ts';
import { hideInChecks } from './hiddenCommands.ts';
import { hideNames } from './hiddenNames.ts';
import { joinedWords, type Values, withoutPlaceholders, withoutValues } from './hiddenWords.ts';
import { ownEntry, setEntry } from './keyedRecord.ts';
import { findQuiet, findQuietSnapshot } from './quietCommits.ts';
import { applyReviewRulesAfterEvent } from './reviewRules.ts';
import type {
  Activity,
  Asked,
  Claim,
  FileState,
  PlanList,
  RunState,
  Turn,
  WaitingState,
} from './runState.ts';
import { judgeTurnsAgain } from './settledTurns.ts';
import {
  addedIn,
  asCodexMeant,
  givenBack,
  holderOf,
  joinHelpers,
  wasTyped,
} from './storedByOlder.ts';
import {
  closeSubagents,
  onSubagentCalled,
  onSubagentEnded,
  onSubagentResult,
  onSubagentStarted,
  onSubagentStopped,
  waitedFor,
} from './subagentRounds.ts';
import { orderTurns, turnById, workedAfter } from './turns.ts';
import {
  forgetTrials,
  markSourceConflict,
  onCommandCompleted,
  recordToolFailure,
  recordVerification,
  runsOf,
} from './verificationReducer.ts';
import {
  agentMovedOn,
  hideInWait,
  onNotification,
  onPermissionRequested,
  startWaiting,
  stopWaiting,
} from './waiting.ts';
import { AT_ONCE, beginsAlike, earliest, isOneMoment, type Told, wayOf, waysOf } from './ways.ts';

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
  noteNumber(state, event);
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
      if (event.cwd && isMoved(event.source, state.cwd)) state.cwd = event.cwd;
      for (const id of event.takesBack ?? []) {
        const back = turnById(state, id);
        if (back) back.takenBack = true;
      }
      for (const id of event.wentOn ?? []) delete turnById(state, id)?.takenBack;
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
      forgetWhole(state, event);
      break;
    case 'tool.completed':
      onToolCompleted(state, event, log);
      forgetWhole(state, event);
      break;
    case 'tool.failed':
      onToolFailed(state, event, log);
      forgetWhole(state, event);
      break;
    case 'subagent.started':
      onSubagentStarted(state, event, log);
      joinHelpers(state, event);
      break;
    case 'subagent.ended':
      onSubagentEnded(state, event, log);
      joinHelpers(state, event);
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

/** Two secrets must not share a number after a start, so the highest of all entries is kept. */
function noteNumber({ counters }: RunState, event: StoredEvent): void {
  const names =
    event.kind === 'tool.called' && 'path' in event.input
      ? event.input.path
      : event.kind === 'tool.completed' && event.result.kind === 'fileChanges'
        ? event.result.changes.map(({ path }) => path).join('\n')
        : '';
  const highest = highestNumber(event.redactions ? JSON.stringify(event) : (names ?? ''));
  if (highest > (counters.lastHidden ?? 0)) counters.lastHidden = highest;
}

/**
 * Whether a session goes along to the folder that an update of it names. A hook tells where the shell of
 * the agent went, and a record of Codex where one turn stands, which can be a command that the person
 * typed. The session stays in its own, unless nothing named one yet.
 */
function isMoved({ channel }: StoredEvent['source'], from: string): boolean {
  return channel === 'rollout' ? !from : channel !== 'hook';
}

function onSessionStarted(state: RunState, e: StoredEventOf<'session.started'>, log: ChangeLog) {
  // One start in another folder makes it a person's session, whatever its prompt says.
  if (!canBeHelperFolder(e.cwd)) {
    state.ranElsewhere = true;
    if (state.internal) state.internal = false;
  } else if (EXPLAINER_CWD.test(e.cwd) && !state.ranElsewhere) state.internal = true;
  // A session that goes on in a copy began with what it copied, whichever start is read first.
  if (!state.startedAt || e.ts < state.startedAt) state.startedAt = e.ts;
  // A compaction starts nothing, and the shell may have gone elsewhere before it.
  if (e.cwd && (e.reason !== 'compact' || !state.cwd)) state.cwd = e.cwd;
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
  if (e.reason && e.reason !== 'startup') state.begunAt = maxTs(state.begunAt, e.ts);
  const where = basename(state.cwd || '') || state.cwd;
  if (e.reason === 'resume') {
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

/**
 * A helper of Codex has turns of its own beside that of the agent, which goes on meanwhile. No event of
 * this session would end one of them, so its work is placed by its time. A helper of Claude Code names
 * the turn of the agent.
 */
const isOfCodexHelper = ({ agentId, source }: StoredEvent) =>
  agentId !== undefined && source.provider === 'codex';

function turnFor(state: RunState, event: StoredEvent): Turn | undefined {
  if (event.turnId) {
    const found = turnById(state, event.turnId);
    // A subagent can work on for long after its turn, and its file can be the first one to be read.
    if (found && !found.prompt && event.ts < found.startedAt) {
      found.startedAt = event.ts;
      orderTurns(state, found);
    }
    if (found) return found;
    // What the person ran stands at their request, and is no work of the agent on it.
    const held = 'byPerson' in event && event.byPerson && addedIn(state, event.turnId);
    if (held) return held;
    if (!isOfCodexHelper(event)) return openForWork(state, event.turnId, event);
  }
  if (isOfCodexHelper(event)) return state.turns.findLast((t) => t.startedAt <= event.ts);
  const byTime = state.turns.find(
    (t) => t.startedAt <= event.ts && (!t.endedAt || event.ts <= t.endedAt),
  );
  // What came before the first request belongs to none, whichever of the two is read first.
  const [first] = state.turns;
  if (!byTime && first && event.ts < first.startedAt) return undefined;
  return byTime ?? currentTurn(state) ?? state.turns[state.turns.length - 1];
}

/** A turn whose request nobody told yet, or only as one in the turn of another. */
function openForWork(state: RunState, id: string, by: StoredEvent): Turn {
  const asked = givenBack(state, id);
  const turn = openTurn(state, id, asked?.text ?? '', asked ? { ...by, ts: asked.at } : by);
  if (asked) turn.askedBy = asked.by;
  return turn;
}

function openTurn(state: RunState, id: string, prompt: string, by: StoredEvent): Turn {
  const { ts, seq } = by;
  judgeTurnsAgain(state);
  // The calls of the agent go on while a helper works, whose file can be the first one to be read.
  if (!by.agentId) leaveRunningCalls(state, id, ts);
  const open = currentTurn(state);
  const isEmpty = open?.prompt === '' && open.activityIds.length === 0;
  // An empty turn that began later is one of its own, whose request is read after this one.
  if (open && open.id !== id && isEmpty && open.startedAt <= ts) {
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
  orderTurns(state, turn);
  takeWorkOfHelpers(state, turn);
  const next = state.turns[turn.index + 1];
  if (next) closeTurn(turn, next.startedAt, seq, 'interrupted', true);
  state.counters.turns = state.turns.length;
  return turn;
}

/**
 * The hook of a helper of Codex comes at once, and the request in which it works can be read after it.
 * Until then its call stood at the request before, or at none.
 */
function takeWorkOfHelpers(state: RunState, turn: Turn): void {
  if (state.provider !== 'codex') return;
  const before = state.turns[turn.index - 1];
  const taken = (before?.activityIds ?? state.activityOrder).filter((callId) => {
    const call = ownEntry(state.activities, callId);
    return call?.agentId && call.turnId === before?.id && call.startedAt >= turn.startedAt;
  });
  if (taken.length === 0) return;
  judgeTurnsAgain(state);
  for (const callId of taken) Object.assign(state.activities[callId] ?? {}, { turnId: turn.id });
  turn.activityIds = [...taken, ...turn.activityIds];
  const checks = state.verifications.filter(({ callId }) => taken.includes(callId));
  for (const check of checks) check.turnId = turn.id;
  turn.verificationIds = [...checks.map(({ id }) => id), ...turn.verificationIds];
  const files = filesOf(state, taken);
  turn.filesTouched = [...new Set([...files.map(({ path }) => path), ...turn.filesTouched])];
  for (const file of files) file.turnIds = [...new Set([...file.turnIds, turn.id])];
  if (!before) return;
  before.activityIds = before.activityIds.filter((callId) => !taken.includes(callId));
  before.verificationIds = before.verificationIds.filter(
    (id) => !turn.verificationIds.includes(id),
  );
  const still = filesOf(state, before.activityIds);
  for (const file of files.filter((one) => !still.includes(one))) {
    file.turnIds = file.turnIds.filter((id) => id !== before.id);
    before.filesTouched = before.filesTouched.filter((path) => path !== file.path);
  }
}

/** The files that these calls changed, as their records or their words tell. */
function filesOf(state: RunState, callIds: readonly string[]): FileState[] {
  const paths = callIds.flatMap((callId) => {
    const { result, writes } = ownEntry(state.activities, callId) ?? {};
    const listed = result?.kind === 'fileChanges' ? result.changes : (writes?.files ?? []);
    const seen = result?.kind === 'command' ? (result.changed?.files ?? []) : [];
    return [...listed, ...seen].map(({ path }) => path);
  });
  return [...new Set(paths)].flatMap((path) => ownEntry(state.files, path) ?? []);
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

/**
 * A call of the agent itself does not outlive its request, so when a later one begins, the agent is
 * at work on no call from before it. How such a call ended, and when, nobody saw.
 */
function leaveRunningCalls(state: RunState, turnId: string, ts: string): void {
  state.running = state.running.filter((callId) => {
    const a = ownEntry(state.activities, callId);
    return a && (a.agentId || a.turnId === turnId || a.startedAt > ts);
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
  // Up to 0.9.0 the task that a Codex agent gave a helper was stored as a request.
  if (e.agentId && e.source.provider === 'codex') return;
  if (state.turns.every((t) => !t.prompt) && isOwnText(e.prompt))
    state.internal = !state.ranElsewhere;
  const id = e.turnId ?? `turn-${state.turns.length + 1}`;
  let turn = turnById(state, id) ?? holderOf(state, e);
  if (turn?.prompt) {
    addPrompt(state, turn, e, log);
    return;
  }
  if (turn) {
    turn.prompt = e.prompt;
    turn.startedAt = e.ts;
    orderTurns(state, turn);
    takeWorkOfHelpers(state, turn);
  } else turn = openTurn(state, id, e.prompt, e);
  turn.askedBy = [wayOf(e)];
  if (wayOf(e) === 'record') wasNotAdded(state.turns[turn.index - 1], e);
  personAnswered(state, e.ts);
  const head = headlineOf(e.prompt, 140);
  log.add('why', head ? `Asked: ${head}` : 'New request', 'reported', {
    author: 'user',
    turn: turn.index,
  });
}

/** A new prompt answers whatever the main agent asked before it. */
function personAnswered(state: RunState, ts: string): void {
  stopWaiting(state, (wait) => wait.agentId === undefined && wait.since <= ts);
}

/** Its two accounts can have other words: a long one is cut, and see `askedWords`. */
function isSameRequest(a: string, b: string): boolean {
  const [x, y] = [askedWords(a), askedWords(b)];
  return x === y || beginsAlike(x, y);
}

/** Whether the two ways can have told one thing of this turn: the agent began nothing in between. */
const isOneMomentOf = (state: RunState, turn: Turn, a: string, b: string) =>
  isOneMoment(a, b) && !workedAfter(state, turn, a < b ? a : b, a < b ? b : a);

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
  const { prompt, startedAt, startSeq, askedBy: by = [] } = turn;
  const asked: Asked[] = [
    { text: prompt, at: startedAt, seq: startSeq, by },
    ...(turn.added ?? []),
  ];
  const untold = asked.filter((one) => !one.by.includes(way));
  const isSame = (one: Asked) => isSameRequest(one.text, text);
  const isNear = (one: Asked) => isOneMomentOf(state, turn, one.at, e.ts);
  const near = untold.filter((one) => isOneMoment(one.at, e.ts)).slice(0, AT_ONCE);
  const hidden = near.find((one) => !isSame(one) && joinedWords(one.text, text) && isNear(one));
  const told =
    (hidden && near.find((one) => isSame(one) && isNear(one))) ?? hidden ?? untold.find(isSame);
  if (told) {
    // The numbers of the record are the same after each start.
    const [first, second] = way === 'record' ? [text, told.text] : [told.text, text];
    told.text = joinedWords(first, second)?.text ?? [first, second].find(holdsHidden) ?? told.text;
    told.by = [...told.by, way];
    if (way === 'record') told.at = e.ts;
  } else {
    // What Claude Code tells by a hook after the end of the turn is the next request: it waited for
    // stop hooks, and has the prompt id of the turn before. The record tells it with the right one.
    const isNext = way === 'hook' && turn.endedAt && e.source.provider === 'claude-code';
    if (!text || isNext) return;
    const own = e.turnId === turn.id ? undefined : e.turnId;
    asked.push({ text, at: e.ts, seq: e.seq, by: [way], ...(own ? { turnId: own } : {}) });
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
  orderTurns(state, turn);
}

/** Takes back what a hook added to a turn whose end was not known yet, when it was the next request. */
function wasNotAdded(
  before: Turn | undefined,
  { prompt, ts }: StoredEventOf<'turn.started'>,
): void {
  const others = before?.added?.filter(
    ({ text, by, at }) =>
      by.includes('record') ||
      !(isSameRequest(text, prompt) || (isOneMoment(at, ts) && joinedWords(text, prompt))),
  );
  if (!before || !others) return;
  if (others.length > 0) before.added = others;
  else delete before.added;
}

/** The agent went back to work on the newest turn, so it is not over. */
function goOn(state: RunState, turn: Turn, ts: string): void {
  if (state.turns.at(-1) !== turn || turn.isOver || turn.endInferred) return;
  if (turn.endedAt === undefined || ts <= turn.endedAt) return;
  const accounts = accountsOf(turn);
  turn.endedAt = undefined;
  keepAccounts(turn, accounts);
  turn.outcome = undefined;
}

function onTurnEnded(state: RunState, e: StoredEventOf<'turn.ended'>, log: ChangeLog) {
  let turn = e.turnId ? turnById(state, e.turnId) : currentTurn(state);
  if (!turn && e.turnId) turn = openForWork(state, e.turnId, e);
  if (!turn) return;
  const { id } = turn;
  const { accounts, answer, last, isNew, hidden, before, movedTo } = answerAt(state, turn, e);
  if (answer && e.parts) sayWhole(state, turn, e, answer, before, log);
  if (turn.endedAt && turn.endedAt !== e.ts) turn.otherEnds = [...(turn.otherEnds ?? []), e.ts];
  // Codex writes one end of a turn, after all of its work. Each hook tells when it arrived, which can
  // be seconds after that.
  const isLast = e.source.channel === 'rollout';
  // The agent went back to work after this end, and that was read first.
  if (!turn.endedAt && !isLast && e.outcome === 'completed' && workedAfter(state, turn, e.ts)) {
    keepAccounts(turn, accounts);
    return;
  }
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
    const same = !isNew || !turn.lastMessage || last?.text === turn.lastMessage;
    // A stop hook can send the agent back to work: the last answer counts, not the first.
    if (same || staysSo || (!isLast && e.ts <= turn.endedAt)) {
      if (last) turn.endedBy = last.by;
      if (movedTo) {
        turn.otherEnds = [...(turn.otherEnds ?? []), turn.endedAt];
        turn.endedAt = movedTo;
      }
      // The same answer keeps the number that a hidden value has in it.
      const isOther = unnumbered(last?.text ?? '') !== unnumbered(turn.lastMessage ?? '');
      if (last && (hidden || isOther)) {
        setLast(state, turn, last.text);
        recordClaim(state, e, last.text, 'final', log, turn);
      }
      keepAccounts(turn, accounts);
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
  if (e.lastMessage !== undefined) setLast(state, turn, answer?.text ?? '');
  turn.endedBy = answer?.by ?? waysOf(e, 'turn', id, 'end');
  keepAccounts(turn, accounts);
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
  closeSubagents(state, e.ts, goesOn);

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
  const head = answer ? headlineOf(answer.text, 140) : '';
  log.add(
    'status',
    head ? `Turn complete: ${head}` : 'Turn complete',
    head ? 'reported' : 'observed',
    { turn: turn.index },
  );
  if (answer) recordClaim(state, e, answer.text, 'final', log, turn);
}

/** What was told so far of the answers of a turn. */
function accountsOf(turn: Turn): readonly Account[] {
  const { accounts, endedAt: at, endSeq: seq = -1, lastMessage: text, endedBy: by = [] } = turn;
  if (accounts || !at || !text) return accounts ?? [];
  return [{ id: '', seq, at, text, by, isLast: turn.isOver }];
}

const timesOf = (accounts: readonly Account[]) => accounts.map(({ at }) => at);

function keepAccounts(turn: Turn, accounts: readonly Account[]): void {
  const [one, ...others] = accounts;
  const isLast = one?.text === turn.lastMessage && one?.at === turn.endedAt;
  if (!one || (isLast && !one.parts && others.length === 0)) delete turn.accounts;
  else turn.accounts = accounts.slice(-2 * AT_ONCE);
}

/** The last words of a turn stand among what is to be reviewed as well. */
function setLast(state: RunState, turn: Turn, text: string): void {
  turn.lastMessage = text;
  const item = state.review.find(({ id }) => id === `claim-without-evidence:${turn.id}`);
  if (item && text) item.detail = clip(text, 300);
}

/**
 * Lays what an end tells over all that was told of the answers of its turn. `answer`: the one that it
 * is an account of, and `last` the last one of the turn. `isNew`: that is this one, and nobody told
 * it before. `before`: the entries that told of this answer before, by their numbers. `movedTo`: when
 * the turn ended after all. A hook can tell it late, and the record before the last block is written.
 */
function answerAt(
  state: RunState,
  turn: Turn,
  e: StoredEventOf<'turn.ended'>,
): {
  accounts: Account[];
  answer?: Answer | undefined;
  last?: Answer | undefined;
  isNew: boolean;
  before: Set<number>;
  movedTo?: string | undefined;
  hidden: boolean;
} {
  const inMessage = hiddenInMessage(state, turn, e);
  hideInTurn(state, turn, inMessage);
  const accounts: Account[] = [...accountsOf(turn)];
  const [count, before] = [accounts.length, new Set(accounts.map(({ seq }) => seq))];
  const ended = accounts.find(({ at }) => at === turn.endedAt);
  if (!e.lastMessage) return { accounts, before, isNew: false, hidden: false };
  const lastMessage = withoutValues(e.lastMessage, inMessage);
  const newest = state.newest?.turn === turn.id ? state.newest : undefined;
  const own = addAccount(accounts, accountOf({ ...e, turnId: turn.id, lastMessage }, newest));
  const { answers, hidden } = answersIn(accounts, (a, b) => isOneMomentOf(state, turn, a, b));
  hideInTurn(state, turn, hidden);
  const answer = answers.find(({ of }) => of.includes(own));
  // What a hook tells behind the end that Codex writes is late.
  const last = answers.find(({ isLast }) => isLast) ?? answers.at(-1);
  for (const { of } of answers) if (!of.includes(own)) for (const { seq } of of) before.delete(seq);
  const isNew = answer !== undefined && answer === last && answer.of.length === 1;
  // Where both told the same words, nothing more can come of either. A second hook can still turn out
  // to be the one of the next answer.
  const kept = answers.flatMap(({ of, ...one }): readonly Account[] => {
    const isSame = of.every(({ parts, text }) => !parts && text === one.text);
    return isSame && of.flatMap(({ by }) => by).length < 3 ? [one] : of;
  });
  return {
    accounts: kept,
    ...{ answer, last, before },
    isNew: isNew && accounts.length > count,
    hidden: hidden.length > 0,
    movedTo: ended && last?.of.includes(ended) && last.at !== turn.endedAt ? last.at : undefined,
  };
}

/** What only one hides of the newest message and the end of the turn, which tells it once more. */
function hiddenInMessage(state: RunState, turn: Turn, e: StoredEventOf<'turn.ended'>): Values {
  const { newest } = state;
  if (e.parts || !e.lastMessage || newest?.turn !== turn.id) return [];
  if (wayOf(e) === 'hook') {
    const isOne = isEndOf(newest.at, e.ts, timesOf(accountsOf(turn)));
    const isCodex = e.source.provider === 'codex';
    if (!isCodex || !isOne || !isOneMomentOf(state, turn, newest.at, e.ts)) return [];
  }
  return joinedWords(newest.text, e.lastMessage)?.values ?? [];
}

/**
 * The whole of an answer that was cut at its limit, said in the place of its pieces. They stand
 * nowhere by themselves then, except for the lines that the cut left whole. `before`: the ends that
 * told less of it, by their numbers.
 */
function sayWhole(
  state: RunState,
  turn: Turn,
  e: StoredEventOf<'turn.ended'>,
  { text }: Account,
  before: ReadonlySet<number>,
  log: ChangeLog,
): void {
  const ids = new Set(e.parts);
  const isPiece = ({ id, eventId = id, seq }: Claim) => ids.has(eventId) || before.has(seq);
  const pieces = claimsIn(state, turn).filter(isPiece);
  recordClaim(state, e, text, 'commentary', log, turn);
  const lines = extractClaims(text, 'commentary', Number.POSITIVE_INFINITY);
  const whole = new Set(lines.map((line) => unnumbered(line.text)));
  if (pieces[0] && pieces[0] === claimsIn(state, turn)[0]) turn.headline = headlineOf(text, 140);
  turn.latest = headlineOf(text, 300);
  dropClaims(state, new Set(pieces.filter((claim) => !whole.has(unnumbered(claim.text)))));
  // A question that was cut was none yet. The whole of it is asked with the last message.
  const isHalf = ({ kind, seq, summary }: WaitingState) =>
    kind === 'question' && before.has(seq) && !whole.has(unnumbered(summary));
  stopWaiting(state, isHalf);
}

/** What is hidden now stands open in what was read of that turn before. */
function hideInTurn(state: RunState, turn: Turn, values: Values): void {
  if (values.length === 0) return;
  if (turn.headline) turn.headline = withoutValues(turn.headline, values);
  if (turn.latest) turn.latest = withoutValues(turn.latest, values);
  if (turn.lastMessage) setLast(state, turn, withoutValues(turn.lastMessage, values));
  hideInAccounts(turn.accounts ?? [], values);
  if (state.newest?.turn === turn.id) state.newest.text = withoutValues(state.newest.text, values);
  for (const wait of state.waits ?? [])
    if (!wait.agentId) wait.summary = withoutValues(wait.summary, values);
  const known = claimsSoFar(state);
  const mine = claimsIn(state, turn);
  for (const claim of mine) {
    known.byText.delete(claimKey(turn.id, claim.text));
    claim.text = withoutValues(claim.text, values);
  }
  // The record can have told these words already, and hidden the value in them.
  const twice = new Set<Claim>();
  for (const claim of mine) {
    const key = claimKey(turn.id, claim.text);
    if (known.byText.has(key)) twice.add(claim);
    else known.byText.set(key, claim);
  }
  dropClaims(state, twice);
}

function dropClaims(state: RunState, dropped: Set<Claim>): void {
  const known = claimsSoFar(state);
  // They are of the newest turn nearly always, and a long session has thousands of others before it.
  for (let i = state.claims.length - 1; dropped.size > 0 && i >= 0; i -= 1) {
    const claim = state.claims[i];
    if (!claim || !dropped.delete(claim)) continue;
    state.claims.splice(i, 1);
    known.read -= 1;
    const key = claimKey(claim.turnId, claim.text);
    if (known.byText.get(key) === claim) known.byText.delete(key);
    const own = known.byTurn.get(claim.turnId);
    own?.splice(own.indexOf(claim), 1);
  }
}

function onAgentMessage(state: RunState, e: StoredEventOf<'agent.message'>, log: ChangeLog) {
  let text = e.text.trim();
  if (!text) return;
  const turn = turnFor(state, e);
  const phase = e.phase ?? 'commentary';
  if (turn && !e.agentId) {
    const ends = e.source.channel === 'rollout' ? accountsOf(turn) : [];
    const end = ends.find(({ at }) => isEndOf(e.ts, at, timesOf(ends)));
    const isOne = end && isOneMomentOf(state, turn, e.ts, end.at);
    const values = isOne && joinedWords(text, end.text)?.values;
    if (values) {
      hideInTurn(state, turn, values);
      text = withoutValues(text, values);
    }
    turn.headline ??= headlineOf(text, 140);
    turn.latest = headlineOf(text, 300);
    state.newest = { ...messageAfter(state.newest, { ...e, text }), turn: turn.id };
  }
  recordClaim(state, e, text, phase, log, turn);
}

interface KnownClaims {
  list: readonly Claim[];
  read: number;
  /** The first claim with these words in this turn. */
  byText: Map<string, Claim>;
  /** What the main agent said in each turn. */
  byTurn: Map<string | undefined, Claim[]>;
}

const knownClaims = new WeakMap<RunState, KnownClaims>();
const claimKey = (turnId: string | undefined, text: string) =>
  `${turnId ?? ''}\0${unnumbered(text)}`;

/** What was said so far. A long session has thousands of sentences, so each is read once. */
function claimsSoFar(state: RunState): KnownClaims {
  let known = knownClaims.get(state);
  if (known?.list !== state.claims || known.read > state.claims.length) {
    known = { list: state.claims, read: 0, byText: new Map(), byTurn: new Map() };
    knownClaims.set(state, known);
  }
  for (; known.read < state.claims.length; known.read++) {
    const claim = state.claims[known.read];
    if (!claim) continue;
    const key = claimKey(claim.turnId, claim.text);
    if (!known.byText.has(key)) known.byText.set(key, claim);
    if (claim.agentId) continue;
    const own = known.byTurn.get(claim.turnId);
    if (own) own.push(claim);
    else known.byTurn.set(claim.turnId, [claim]);
  }
  return known;
}
const claimsIn = (state: RunState, turn: Turn): readonly Claim[] =>
  claimsSoFar(state).byTurn.get(turn.id) ?? [];

function recordClaim(
  state: RunState,
  e: StoredEvent,
  text: string,
  phase: 'commentary' | 'final',
  log: ChangeLog,
  turn: Turn | undefined,
) {
  const extracted = extractClaims(text, phase);
  const isFirstOfTurn = turn !== undefined && claimsIn(state, turn).length === 0;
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

/** The input as the state keeps it. A long command is cut, so what it writes is read first. */
function keptInput(
  given: ToolInput,
  cwd: string,
): Pick<Activity, 'input' | 'reading' | 'whole' | 'writes'> {
  if (given.kind !== 'command') return { input: given };
  const input = given.cwd ? { ...given, cwd: wholePath(given.cwd, cwd) } : given;
  const from = input.cwd ?? (cwd || undefined);
  const found = commandWrites(input.command, from);
  // The brackets of a placeholder look like a pattern to a shell, and no shell has seen them.
  for (const write of found.files)
    if (write.pattern && !withoutPlaceholders(write.named ?? '').includes('['))
      delete write.pattern;
  const isShort = input.command.length <= 1200;
  // What a short one leaves for a later step is read again when somebody asks for it.
  const asked = isShort ? [] : [found.makes, found.leaves, found.shows];
  const isWork = [found.files, found.unread, ...asked].some((list) => list?.length);
  const writes = isWork ? { writes: found } : {};
  if (isShort) return { input, ...writes };
  return {
    input: { ...input, command: `${input.command.slice(0, 1200)}…` },
    reading: readCommand(input.command, from, found),
    whole: input.command,
    ...writes,
  };
}

/**
 * Lets go of the text of a long command when its checks were judged for the last time. Of a command
 * that came back while it ran the end can still come.
 */
function forgetWhole(state: RunState, { callId }: Pick<StoredEventOf<'tool.called'>, 'callId'>) {
  const a = ownEntry(state.activities, callId);
  if (a?.whole === undefined) return;
  if (a.sourceConflict || (isOwnRecord(a.resultFidelity) && a.exit?.observation !== 'unknown'))
    delete a.whole;
}

function onToolCalled(state: RunState, e: StoredEventOf<'tool.called'>, log: ChangeLog) {
  if (e.hiddenNow) hideInChecks(state, e.hiddenNow);
  const existing = ownEntry(state.activities, e.callId);
  if (existing) {
    upgradeLateToolCall(state, existing, e, log);
    return;
  }
  const turn = wasTyped(state, e) ?? turnFor(state, e);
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
    ...(e.byPerson ? { byPerson: true } : {}),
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
  // What the person ran says nothing about the work of the agent, which may be over or go on.
  const isAgents = !e.agentId && !e.byPerson;
  if (lane) {
    lane.toolCalls += 1;
    onSubagentCalled(state, lane, activity);
  } else if (isAgents && turn?.isOver && turn.endedAt) {
    // Its hook was late. The call began before that end, and nobody has to tell its result any more.
    if (e.ts > turn.endedAt) activity.startedAt = turn.endedAt;
    endRunningCalls(state, turn.endedAt, (a) => a === activity);
  } else if (isAgents && turn) goOn(state, turn, e.ts);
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

const folderOf = (state: RunState, { input }: Activity) =>
  (input.kind === 'command' && input.cwd) || state.cwd;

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
  // The command that a script still ran when the person stopped it. Where a hook told of that one, it
  // is a step already.
  const command = e.input.kind === 'command' ? e.input.command : undefined;
  const isIt = ({ input, endedAt = '~' }: Activity) =>
    input.kind === 'command' && input.command === command && endedAt >= (a.endedAt ?? '');
  if (stepsOf(state, a).some(isIt)) return;
  const previousInputKind = a.input.kind;
  const previousTurn = turnById(state, a.turnId);
  const turn = turnFor(state, e);
  if (previousTurn && turn && previousTurn.id !== turn.id)
    previousTurn.activityIds = previousTurn.activityIds.filter((id) => id !== a.callId);
  if (turn && !turn.activityIds.includes(a.callId)) turn.activityIds.push(a.callId);
  a.turnId = turn?.id ?? a.turnId;
  a.agentId = e.agentId ?? a.agentId;
  a.toolName = e.toolName;
  a.kind = e.input.kind;
  a.title = clip(e.title, 200);
  hideInWait(state, a);
  const folder = folderOf(state, a);
  const { files: named = [] } = a.writes ?? {};
  Object.assign(a, keptInput(e.input, state.cwd));
  hideNames(state, a, named, a.writes?.files ?? []);
  if (folderOf(state, a) !== folder) ranInOtherFolder(state, a);
  delete a.filesBefore;
  a.startedAt = e.ts;
  if (!a.resultDurationExplicit && a.endedAt) a.durationMs = msBetween(e.ts, a.endedAt);
  a.seqCalled = e.seq;
  a.callFidelity = candidateFidelity;
  if (previousInputKind !== 'command' && e.input.kind === 'command') state.counters.commands += 1;
  if (previousInputKind === 'command' && e.input.kind !== 'command') state.counters.commands -= 1;
  const lane = e.agentId ? ownEntry(state.subagents, e.agentId) : undefined;
  if (lane && resultOnlyPlaceholder) lane.toolCalls += 1;
  if (lane) onSubagentCalled(state, lane, a);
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
  waitAgain(state, a);
}

/**
 * The person stopped an edit or a tool, and it came to its end all the same: that is told after the
 * stop. A command keeps its stop until then, for its checks are judged again with the better record.
 */
function forgetStop(state: RunState, a: Activity, { result }: StoredEventOf<'tool.completed'>) {
  if (a.failureCause !== 'interrupted' || a.sourceConflict) return;
  if (a.input.kind === 'command' || a.kind === 'subagent' || result.kind === 'command') return;
  state.issues = state.issues.filter(({ callId }) => callId !== a.callId);
  const checks = state.verifications.filter(({ callId }) => callId === a.callId);
  if (checks.length > 0) {
    judgeTurnsAgain(state);
    state.verifications = state.verifications.filter((one) => !checks.includes(one));
    const turn = turnById(state, a.turnId);
    if (turn)
      turn.verificationIds = turn.verificationIds.filter((id) => !checks.some((v) => v.id === id));
  }
  state.counters.toolFailures -= 1;
  a.isError = false;
  for (const key of ['errorExcerpt', 'failureCause', 'maybeRefused', 'seqCompleted'] as const)
    delete a[key];
  waitAgain(state, a);
}

function waitAgain(state: RunState, a: Activity): void {
  a.status = 'running';
  a.endedAt = undefined;
  state.running.push(a.callId);
}

function onToolCompleted(state: RunState, given: StoredEventOf<'tool.completed'>, log: ChangeLog) {
  const e = asCodexMeant(given, state);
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
  forgetStop(state, a, e);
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

  const turn = turnById(state, a.turnId);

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

/**
 * A command that came back while it went on was known to write up to then. Its end is known now, and
 * a check that ran between the two did not see all that it wrote.
 */
function wroteUntil(state: RunState, callId: string, { ts, seq }: StoredEvent) {
  const isOwn = (one: { callId: string }) => one.callId === callId;
  const files = Object.values(state.files).filter((file) => file.lastCallId === callId);
  const unread = state.unreadChanges?.filter(isOwn) ?? [];
  if (files.length + unread.length === 0) return;
  judgeTurnsAgain(state);
  for (const file of files) {
    Object.assign(file, { lastChangedAt: ts, lastChangeSeq: seq });
    noteEdit(state, file);
    // Beside a recorded file, what only words name takes nothing away.
    if (!file.inferred || !hasRecordedFile(state)) outdateRuns(state, file);
  }
  const others = state.unreadChanges?.filter((one) => !isOwn(one)) ?? [];
  if (unread.length > 0)
    state.unreadChanges = [...others, ...unread.map((one) => ({ ...one, at: ts, seq }))];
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
  const turn = turnById(state, a.turnId);
  if (e.result.kind === 'command' && a.result?.kind === 'command') {
    const existingVerdict = commandVerdict(a.result.exit, a.isError);
    const incomingVerdict = commandVerdict(e.result.exit, e.isError);
    // It was stopped, and its process went on to this end. The stop says nothing of how it ended.
    const wasStopped = a.failureCause === 'interrupted' && a.result.exit.code === undefined;
    if (!wasStopped && terminalVerdictsConflict(existingVerdict, incomingVerdict)) {
      markSourceConflict(state, a, e, log);
      return;
    }
    if (candidateFidelity <= (a.resultFidelity ?? -1)) return;
    if (e.ts > (a.endedAt ?? '')) wroteUntil(state, a.callId, e);
    a.exit = e.result.exit;
    a.isError = e.isError;
    a.status = e.isError ? 'failed' : 'completed';
    a.failureCause = undefined;
    a.maybeRefused = undefined;
    const prevEndedAt = a.endedAt;
    a.endedAt = e.ts;
    a.seqCompleted = e.seq;
    a.durationMs = e.durationMs ?? msBetween(a.startedAt, e.ts);
    a.resultDurationExplicit = e.durationMs !== undefined;
    a.resultFidelity = candidateFidelity;
    // Of the rest nothing new can be told.
    if (a.gitWork === 'unsure') {
      const { outputExcerpt, gitOperation } = e.result;
      recordGitWork(state, a, e, log, outputExcerpt, incomingVerdict, gitOperation);
      // Whether it made its commit decides what Git can bring back.
      readOnceMore(state, a);
    }
    findQuiet(state, a, e.result.outputExcerpt, log);
    const full: Activity = { ...a, result: e.result, exit: e.result.exit };
    const previous = state.verifications.filter((v) => v.callId === a.callId);
    // They were judged when its text was whole.
    const isJudged = lostText(full) && previous.some(({ outcome }) => outcome !== 'unknown');
    if (previous.length > 0 && !isJudged) {
      judgeTurnsAgain(state);
      state.verifications = state.verifications.filter((v) => v.callId !== a.callId);
      if (turn)
        turn.verificationIds = turn.verificationIds.filter(
          (id) => !previous.some((v) => v.id === id),
        );
    }
    const verifications = isJudged ? [] : runsOf(state, full, e.seq);
    forgetTrials(state, a, verifications);
    for (const verification of verifications) {
      const before = previous.find((v) => v.id === verification.id);
      const changed = before === undefined || before.outcome !== verification.outcome;
      recordVerification(state, a, verification, e, log, turn, changed);
    }
    if (
      previous.some((v) => v.outcome === 'pass') &&
      !verifications.some((v) => v.outcome === 'pass')
    )
      recheckOtherSpans(state, e.seq, log);
    // The better record can be the first with a list of the changed files, or with an exit code.
    // A list that an earlier record brought is not taken over a second time.
    const { changed } = a.result;
    if ((e.result.changed && !changed) || a.openWrites) {
      const result = changed ? { ...e.result, changed: undefined } : e.result;
      applyCommandWrites(state, a, { ...e, result }, log, turn);
    }
    const endedMoved =
      prevEndedAt !== e.ts && Boolean(state.gitSteps?.some(({ callId }) => callId === a.callId));
    followGit(state, a, e, e.result.outputExcerpt, log, undefined, endedMoved);
    a.result = trimResultForState(e.result);
    return;
  }
  if (e.result.kind === 'fileChanges' && a.result?.kind === 'fileChanges') {
    if (candidateFidelity <= (a.resultFidelity ?? -1)) return;
    judgeTurnsAgain(state);
    const known = a.result.changes;
    const prevByOld = new Map<FileChange, FileChange['hunks']>();
    const prevByPath = new Map<string, FileChange['hunks']>();
    for (const c of known) {
      const f = ownEntry(state.files, c.path);
      if (f && f.lastCallId === a.callId) prevByOld.set(c, f.lastHunks);
    }
    for (const c of e.result.changes) {
      const f = ownEntry(state.files, c.path);
      if (f && f.lastCallId === a.callId) prevByPath.set(c.path, f.lastHunks);
    }
    hideNames(state, a, known, e.result.changes);
    for (const change of e.result.changes) {
      const old =
        known.find((c) => c.path === change.path) ??
        known.find((c) => c.path === change.movedFrom && isNameOnly(c));
      if (!old || (!old.applied && change.applied)) {
        // The better record says the patch went in after all.
        if (old)
          state.issues = state.issues.filter(
            (issue) => issue.callId !== a.callId || issue.kind !== 'patchFailed',
          );
        const at =
          a.seqCompleted !== undefined && a.endedAt === e.ts ? { ...e, seq: a.seqCompleted } : e;
        applyFileChange(state, a, change, at, log, turn, { byTool: true });
        continue;
      }
      if (isNameOnly(old)) tellChange(state, a, old, change, turn);
      const oldLines = old.linesAdded + old.linesRemoved;
      const newLines = change.linesAdded + change.linesRemoved;
      const file = ownEntry(state.files, change.path);
      if (!file) continue;
      file.linesAdded += change.linesAdded - old.linesAdded;
      file.linesRemoved += change.linesRemoved - old.linesRemoved;
      state.counters.linesAdded += change.linesAdded - old.linesAdded;
      state.counters.linesRemoved += change.linesRemoved - old.linesRemoved;
      if (change.linesRemovedUnknown) markRemovedUnknown(state, file);
      // Another call can have changed it since. Then the last change is that one.
      if (file.lastCallId === a.callId) {
        if (change.hunks) {
          noteSkippedTests(
            state,
            file,
            change,
            prevByOld.has(old) ? prevByOld.get(old) : prevByPath.get(change.path),
          );
          file.lastHunks = change.hunks.slice(0, 20);
          delete file.linesOf;
        }
        if (file.lastCallId === a.callId && file.lastChangedAt === e.ts) {
          file.lastChangeSeq = Math.min(file.lastChangeSeq, e.seq);
        } else {
          file.lastChangedAt = e.ts;
          file.lastChangeSeq = e.seq;
        }
        file.lastAgentId = e.agentId;
      }
      noteEdit(state, file);
      if ((oldLines === 0 && newLines > 0) || (isNameOnly(old) && !isNameOnly(change)))
        logChange(log, change, e.agentId);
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
  const script = e.cause === 'interrupted' && ownEntry(state.activities, e.callId);
  for (const { callId, seqCompleted } of script ? stepsOf(state, script) : [])
    if (seqCompleted === undefined) onToolFailedInner(state, { ...e, callId }, log);
  const a = ownEntry(state.activities, e.callId);
  if (a) {
    a.errorExcerpt = a.errorExcerpt === undefined ? undefined : clip(a.errorExcerpt, 400);
    if (a.result?.kind === 'command')
      a.result = { ...a.result, outputExcerpt: clip(a.result.outputExcerpt, 240) };
  }
}

/**
 * What a script of Codex had begun when the person stopped it. Its record tells the end of the script
 * alone, and only hooks tell of the calls in it.
 */
function stepsOf(state: RunState, script: Activity): Activity[] {
  if (script.toolName !== 'exec' || script.input.kind !== 'other') return [];
  // The hooks of what came after it can be read before its end.
  const { agentId, startedAt: from, endedAt: until = '~' } = script;
  return Object.values(state.activities).filter(
    (one) =>
      one !== script && one.agentId === agentId && one.startedAt >= from && one.startedAt <= until,
  );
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
  const { inputMark } = a;
  completeActivity(state, e.callId, e);
  a.status = 'failed';
  a.isError = true;
  a.errorExcerpt = e.errorExcerpt;
  noteCause(a, e);
  // By this mark a request for a permission is found, and that decides whether the call began.
  if (e.maybeRefused) a.inputMark = inputMark;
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

function noteCause(a: Activity, e: StoredEventOf<'tool.failed'>): void {
  a.failureCause = e.cause;
  a.maybeRefused = e.maybeRefused;
  a.byHook = e.byHook;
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
  const turn = turnById(state, a.turnId);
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
  noteCause(a, e);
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

/** So many lists of steps are kept, because the other way can still tell them. */
const KEPT_LISTS = 4;

/** Two times of the record are compared if there are, because a hook can be late. */
function isAfter(a: Told, b: Told): boolean {
  const way = a.record && b.record ? 'record' : 'hook';
  const [x, y] = a[way] && b[way] ? [a[way], b[way]] : [earliest(a), earliest(b)];
  return (x ?? '') >= (y ?? '');
}

const newestList = (lists: readonly PlanList[]) =>
  lists.reduce<PlanList | undefined>((a, b) => (a && !isAfter(b.at, a.at) ? a : b), undefined);

function onPlanUpdated(state: RunState, e: StoredEventOf<'plan.updated'>, log: ChangeLog) {
  const before = state.plan.items;
  const way = wayOf(e);
  let { lists = [] } = state.plan;
  let items: PlanItem[];
  if (e.mode === 'replace') {
    items = e.items.map(({ statusKnown: _known, ...i }) => i);
    // Where a script of Codex sets the steps, the hook and the record have no name in common, and both
    // tell each list. So the same list from the other way is its second account.
    const words = JSON.stringify(items);
    const known = lists.find((one) => !one.at[way] && JSON.stringify(one.items) === words);
    const told: PlanList = { items, at: { ...known?.at, [way]: e.ts } };
    // The record tells the lists in their order.
    lists =
      known && way === 'hook'
        ? lists.map((one) => (one === known ? told : one))
        : [...lists.filter((one) => one !== known), told].slice(-KEPT_LISTS);
    state.plan.lists = lists;
    const newest = newestList(lists) ?? told;
    const isShown = JSON.stringify(newest.items) === JSON.stringify(before);
    if (isShown && (known || newest !== told)) return;
    items = newest.items;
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
    lists = [{ items, at: { [way]: maxTs(earliest(newestList(lists)?.at ?? {}), e.ts) } }];
  }
  state.plan = {
    items,
    lists,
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
  findQuietSnapshot(state, e, log);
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
