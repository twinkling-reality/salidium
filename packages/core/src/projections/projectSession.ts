import type {
  Epistemic,
  ExitStatus,
  MethodStatus,
  PlanItem,
  SessionGroundingSummary,
  SessionStatus,
  VerificationProjection,
} from '@salidium/protocol';
import { headlineOf } from '../claims/classifyAgentMessage.ts';
import { groundSessionClaimsAndPlan, namesAFile } from '../claims/groundSessionClaims.ts';
import { basename, clip, shortSha } from '../state/changeLog.ts';
import { knownName } from '../state/commandWrites.ts';
import { groupOf } from '../state/fileGroups.ts';
import { fateOf, wentWithFolder } from '../state/filesBack.ts';
import { ownEntry } from '../state/keyedRecord.ts';
import { describeVerification, planState } from '../state/reducer.ts';
import type {
  Activity,
  Claim,
  Explanation,
  FileState,
  ReviewItem,
  RunState,
  Turn,
  Verification,
  WaitingState,
} from '../state/runState.ts';
import { waitingEpistemic } from '../state/runState.ts';
import { atWorkSince } from '../state/subagentRounds.ts';
import { explainRun } from '../state/verificationReducer.ts';
import {
  beganAfter,
  compareRuns,
  coversFile,
  newestRun,
  ofTheFiles,
  openFailures,
} from '../verification/judgeRuns.ts';
import { judgeSession, type SessionJudgment } from '../verification/judgeSession.ts';
import { scriptOfRun } from '../verification/runArguments.ts';
import { countChanges, filesAreAFloor, onlyDocuments } from './countChanges.ts';
import { effectiveStatus } from './summarizeSession.ts';
import { signsOfMore, type UnseenChange, unseenChanges } from './unseenChanges.ts';

/**
 * `looksLikeTask` lived in this file and gated exactly one facet, while the change log took the
 * same claims ungated, so `left` entries were asserted from prose that Left itself would have
 * refused. It is the classifier's `remaining` rule now, so the gate applies wherever
 * the claim goes. Re-exported because its regression suite names this module.
 */
export { looksLikeTask } from '../claims/classifyAgentMessage.ts';

/**
 * The projection returns everything it knows; deciding what to show is the client's job
 * (progressive disclosure per section), not a global "how much text" knob. Raw records stay
 * a drill-through.
 */

/** A running call older than this is not shown as the current activity. */
export const ACTIVE_CALL_MAX_AGE_MS = 10 * 60_000;

/**
 * The one-line answer to "can I trust what happened here?", derived by the named rules in
 * `verdict()`. `because` states the evidence and its caveat in plain words — the caveat is the
 * content, not decoration, because an inferred pass is not the same fact as an observed one.
 */
export interface VerdictView {
  headline: string;
  tone: 'pass' | 'fail' | 'attention' | 'working' | 'neutral';
  epistemic: Epistemic;
  because?: string;
  /** Timestamp of the evidence `because` refers to, for the client to render in local time. */
  at?: string;
  refs: string[];
}

export interface Line {
  text: string;
  epistemic: Epistemic;
  /** Event ids or activity ids to drill into. */
  refs: string[];
  at?: string;
  /** Who said it, for reported lines. */
  author?: 'agent' | 'user' | 'subagent';
}

export interface StripView {
  status: SessionStatus;
  statusSince?: string;
  activeTitle?: string;
  activeSince?: string;
  model?: string;
  turns: number;
  filesChanged: number;
  linesAdded: number;
  linesRemoved: number;
  commits: number;
  latestVerification?: VerificationRow;
  reviewOpen: number;
  remaining: number;
  waiting?: {
    kind: WaitingState['kind'];
    summary: string;
    since: string;
    epistemic: 'observed' | 'reported';
  };
}

export interface FileRow {
  path: string;
  changeCount: number;
  linesAdded: number;
  linesRemoved: number;
  kinds: FileState['kinds'];
  firstChangedAt: string;
  lastChangedAt: string;
  lastChangeSeq?: number;
  lastChangePlace?: number;
  lastCallId: string;
  lastAgentId?: string;
  /** A command changed it, so its lines are not known and the counts are floors. */
  linesUnknown?: true;
  /** Only the words of commands say that it changed. */
  inferred?: true;
  /** It changed while another session worked in the same folder, so it may be the work of that one. */
  shared?: true;
  /**
   * Shown, and not counted as unchecked: named only by words beside recorded files (`inferred`), or
   * a document that changed after the checks.
   */
  aside?: true;
  /** A full-scope passing check ran after the last change (derived; see verifiedBy). */
  verifiedAfter: boolean;
  /** Whether post-edit verification came from behavioral test execution or static type/build check. */
  verificationLevel?: 'test' | 'static-check' | 'none';
  /** Label of that check, e.g. "45/45 tests passed (vitest)". */
  verifiedBy?: string;
  /** What may have changed it after that check, or taken it away, as a sentence. No record says so. */
  mayHaveChanged?: string;
  turnIndexes: number[];
  /** Nearest agent-reported rationale from the same turn (reported), if any. */
  reason?: Line;
}

interface CommandRow {
  callId: string;
  command: string;
  description?: string;
  at: string;
  status: Activity['status'];
  exit?: ExitStatus;
  durationMs?: number;
  isVerification: boolean;
  turnIndex?: number;
  agentId?: string;
}

export interface CommitRow {
  sha: string;
  at: string;
  callId?: string;
}

export interface VerificationSummaryRow extends VerificationRow {
  /** Runs of this method after this one whose outcome could not be read. */
  laterUnreadable: number;
}

export interface VerificationRow {
  id: string;
  callId: string;
  /** When it began. A run that began before a change did not see it: see `beganAfter`. */
  startedAt?: string;
  startSeq?: number;
  at: string;
  seq?: number;
  label: string;
  method: Verification['method'];
  runner?: string;
  outcome: Verification['outcome'];
  counts?: Verification['counts'];
  scope: Verification['scope'];
  /** What `openFailures` compares: the one check and the folder it ran in. */
  check?: string;
  folder?: string | null;
  others?: Verification['others'];
  /** Where in its command it stands, to tell it from a change in the same command. */
  place?: number;
  /** What limits the result, in one sentence: why it is not known, or how it was read. */
  note?: string;
  exit: ExitStatus;
  epistemic: Epistemic;
  caveats: string[];
  stale: boolean;
  command: string;
  summary?: string;
  visualObservation?: Verification['visualObservation'];
  failureExcerpt?: string;
  turnIndex?: number;
  agentId?: string;
}

export interface ReviewRow {
  id: string;
  rule: string;
  severity: ReviewItem['severity'];
  label: string;
  instance?: string;
  summary: string;
  detail?: string;
  refs: string[];
  createdAt: string;
  epistemic: Epistemic;
}

/**
 * One rule's open items, gathered.
 *
 * Review is the section that decides whether a human has to stop, and one row per occurrence meant
 * a run that cleared a cache before
 * each of twenty test runs printed twenty rows reading "Recursive force delete", which is one fact
 * told twenty times and reads as twenty problems. It is the same collapse the session flow already
 * applies to runs of identical work — say the kind once, say how many, and keep the occurrences
 * one gesture away.
 *
 * `occurrences` is how many times the rule fired; `items` is those occurrences with identical text
 * folded together. The two counts differing is itself the answer to "is this one thing repeated or
 * twenty different ones", which is the question that decides whether the reader has to look.
 */
interface ReviewGroup {
  rule: string;
  label: string;
  severity: ReviewItem['severity'];
  occurrences: number;
  /** Distinct occurrences, most recent first, each carrying how many times it repeated. */
  items: Array<ReviewRow & { repeats: number }>;
  /** Latest occurrence, so groups can be ordered by recency within a severity. */
  createdAt: string;
}

export interface LeftRow {
  id: string;
  text: string;
  status: PlanItem['status'] | 'failing' | 'reported';
  epistemic: Epistemic;
  source: 'plan' | 'verification' | 'agent';
  refs: string[];
}

/** Commands that the client answers itself, so the agent never sees them. A skill is a request. */
const CLIENT_COMMAND =
  /^\/(?:add-dir|agents|clear|compact|config|context|copy|cost|doctor|effort|exit|export|fast|feedback|help|hooks|ide|login|logout|mcp|memory|model|permissions|plugin|quit|release-notes|rename|resume|rewind|status|statusline|theme|usage|vim)(?:\s|$)/;

interface TurnRow {
  id: string;
  index: number;
  prompt: string;
  headline?: string;
  startedAt: string;
  endedAt?: string;
  startSeq?: number;
  endSeq?: number;
  outcome?: Turn['outcome'];
  lastMessage?: string;
  activityCount: number;
  files: string[];
  linesAdded: number;
  linesRemoved: number;
  linesUnknown?: true;
  verifications: VerificationRow[];
  activities: ActivityRow[];
  claims: Line[];
}

interface ActivityRow {
  callId: string;
  kind: Activity['kind'];
  title: string;
  toolName: string;
  startedAt: string;
  durationMs?: number;
  status: Activity['status'];
  agentId?: string;
  isVerification: boolean;
  exit?: ExitStatus;
  eventIds: string[];
}

/**
 * The dense report: the pieces a spatial layout needs, pre-separated so the client never has to
 * re-parse prose it was handed.
 *
 * `chain` and `approaches` used to live here — the agent's ordered discoveries and its stated
 * steps — and no renderer has read either since the three-column account was deleted from the web
 * and from `salidium show`. They are gone rather than carried: a projection nothing draws is a
 * region waiting to be filled, and filling regions is the fault this whole change is about.
 * The claims themselves are unaffected; they reach the reader through the change log, which is
 * where a statement the agent made in passing belongs.
 */
export interface ReportView {
  /**
   * The agent's latest statement, quoted and attributed. It asserts only that the agent said this
   * — no heading, no kind — which is why it may show a claim the classifier could not place.
   */
  whatNow?: Line;
  /** File the agent is working in right now, if it is editing. */
  editing?: string;
  ask?: Line;
  plan: Array<{ text: string; status: PlanItem['status'] }>;
  files: Array<{ path: string; mark: '~' | '+' | '-' }>;
  runtimeMs?: number;
}

export interface SessionView {
  strip: StripView;
  verdict: VerdictView;
  report: ReportView;
  /** Generated explanation, when one exists. Always rendered as generated, never as observed. */
  explained?: Explanation;
  review: {
    glance: string;
    items: ReviewRow[];
    /** The same items, one entry per rule. What every surface should render. */
    groups: ReviewGroup[];
    resolvedCount: number;
  };
  changes: {
    glance: string;
    files: FileRow[];
    commands: CommandRow[];
    commits: CommitRow[];
    /** Without a recorded edit: why files may have changed all the same. */
    unrecorded?: string;
    /** With recorded edits: commands that may have changed more files than the list names. */
    unread?: Line;
    /** Commands may have changed more files than the list names, so its length is a floor. */
    atLeast?: true;
    /** Temporary files, caches and logs that the work left behind. Neither listed nor counted. */
    scratch?: Line;
  };
  verified: {
    glance: string;
    runs: VerificationRow[];
    /**
     * One row per method for the at-a-glance columns, which have room for a line per method and
     * not a line per run.
     *
     * It used to be the *latest* run of each method, computed independently by each renderer. On
     * a provider where a run's outcome is often unreadable that can print a question mark directly
     * above a lane showing readable results. It is the latest run whose outcome could be *read*,
     * and `laterUnreadable`
     * counts the runs after it that could not, so the row can say it is not the latest. Saying
     * less than we know is the one thing this page is not allowed to do; saying it without that
     * count would be the other one.
     */
    summary: VerificationSummaryRow[];
    byMethod?: VerificationProjection['byMethod'];
    unverifiedFiles: string[];
    /** Why changed files count as unverified, when some do. */
    uncoveredBecause?: string;
    /** Commands that may have changed files after the check that covers them, as a sentence. */
    mayHaveChanged?: string;
    claims: Line[];
  };
  left: { glance: string; items: LeftRow[]; planExplanation?: string };
  grounding: SessionGroundingSummary;
  turns: TurnRow[];
  subagents: Array<{
    id: string;
    agentType?: string;
    description?: string;
    startedAt: string;
    endedAt?: string;
    toolCalls: number;
    filesChanged?: string[];
    lastMessage?: string;
    /** The record the row is reading from, so it can be opened like everything else. */
    eventId: string;
  }>;
  ingest: { warnings: number; redactions: number; compactions: number };
  /**
   * What this session's agent consumed, when any of it was observed.
   *
   * Observed tokens only, and absent rather than zeroed when nothing was seen: a transcript that
   * was already fully read before `agent.usage` existed emits none, and a session reporting four
   * zeroes would be asserting a measurement it never made.
   */
  usage?: {
    messages: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
  };
}

export function projectSession(state: RunState, now: number = Date.now()): SessionView {
  const status = effectiveStatus(state, now);
  const known = lookUp(state);
  const checks = ofTheFiles(state.verifications);
  const verificationRows = checks.sort(compareRuns).map((v) => toVerificationRow(state, known, v));
  const latestVerification = verificationRows[verificationRows.length - 1];
  const judged = judgeSession(state);
  const files = Object.values(state.files)
    .filter((file) => !judged.scratch.has(file.path))
    .sort((a, b) => b.lastChangeSeq - a.lastChangeSeq);
  const lastEditSeq = files.reduce(
    (max, f) =>
      groupOf(state, f) === 'document' || judged.aside.has(f.path)
        ? max
        : Math.max(max, f.lastChangeSeq ?? 0),
    0,
  );
  const changes = countChanges(state);
  const scratch = scratchLine(state, judged.scratch);
  const uncovered = new Set(judged.uncovered);
  const pass = passToName(judged);
  const mayHaveChanged = pass ? unreadAfter(state, pass) : undefined;
  const openReview = state.review.filter((r) => r.resolvedSeq === undefined);
  const attention = openReview.filter((r) => r.severity !== 'info');
  const reviewRows = openReview
    .slice()
    .sort(
      (a, b) => severityRank(b.severity) - severityRank(a.severity) || b.createdSeq - a.createdSeq,
    )
    .map(toReviewRow);
  const left = leftSection(state);
  // Root foreground running call takes priority; when the root agent is waiting on active
  // subagent lanes while working, surface the running subagent activity or open subagents.
  const activeCall = [...state.running]
    .reverse()
    .map((id) => ownEntry(state.activities, id))
    .find((a) => a && !a.agentId && now - Date.parse(a.startedAt) < ACTIVE_CALL_MAX_AGE_MS);

  const runningSubCalls =
    !activeCall && status === 'working'
      ? [...state.running]
          .reverse()
          .map((id) => ownEntry(state.activities, id))
          .filter((a): a is Activity =>
            Boolean(a?.agentId && now - Date.parse(a.startedAt) < ACTIVE_CALL_MAX_AGE_MS),
          )
      : [];
  const subCall = runningSubCalls[0];
  const openSubagents =
    !activeCall && status === 'working'
      ? Object.values(state.subagents).filter(
          (s) => !s.endedAt && now - Date.parse(atWorkSince(s)) < ACTIVE_CALL_MAX_AGE_MS,
        )
      : [];

  let activeTitle: string | undefined;
  let activeSince: string | undefined;
  let verdictActive: { title: string; startedAt: string; refs: string[] } | undefined;

  if (status === 'working') {
    if (activeCall) {
      activeTitle = activeCall.title;
      activeSince = activeCall.startedAt;
      verdictActive = {
        title: activeCall.title,
        startedAt: activeCall.startedAt,
        refs: [activeCall.callId],
      };
    } else if (subCall) {
      const activeLaneIds = new Set<string>();
      for (const c of runningSubCalls) {
        if (c.agentId) activeLaneIds.add(c.agentId);
      }
      for (const s of openSubagents) {
        activeLaneIds.add(s.id);
      }
      const activeSubCount = Math.max(1, activeLaneIds.size);
      activeTitle =
        activeSubCount > 1
          ? `${activeSubCount} subagents active · ${subCall.title}`
          : `Subagent: ${subCall.title}`;
      activeSince = subCall.startedAt;
      verdictActive = {
        title: activeTitle,
        startedAt: subCall.startedAt,
        refs: [subCall.callId],
      };
    } else if (openSubagents.length > 0) {
      const latestOpen = openSubagents[openSubagents.length - 1];
      if (latestOpen) {
        const subLabel = latestOpen.description ?? latestOpen.agentType ?? latestOpen.id;
        activeTitle =
          openSubagents.length > 1
            ? `${openSubagents.length} subagents active · ${subLabel}`
            : `Subagent: ${subLabel}`;
        activeSince = atWorkSince(latestOpen);
        verdictActive = {
          title: activeTitle,
          startedAt: atWorkSince(latestOpen),
          refs: [latestOpen.eventId],
        };
      }
    }
  }

  const strip: StripView = {
    status,
    statusSince: status === state.status ? state.statusSince : state.lastEventAt,
    activeTitle,
    activeSince,
    model: state.model,
    turns: state.turns.length,
    filesChanged: changes.files,
    linesAdded: changes.linesAdded,
    linesRemoved: changes.linesRemoved,
    commits: state.git.commits.length,
    latestVerification,
    reviewOpen: attention.length,
    remaining: left.items.length,
    waiting: state.waiting
      ? {
          kind: state.waiting.kind,
          summary: state.waiting.summary,
          since: state.waiting.since,
          epistemic: waitingEpistemic(state.waiting),
        }
      : undefined,
  };

  const currentTurn = state.turns[state.turns.length - 1];
  const markOf = (f: FileState): '~' | '+' | '-' =>
    f.kinds.includes('delete') ? '-' : f.kinds.includes('add') && f.kinds.length === 1 ? '+' : '~';

  const effectiveActiveCall = activeCall ?? subCall;
  const whatNow = whatLines(state, effectiveActiveCall, currentTurn, files, status)[0];

  const unrecorded = unrecordedChanges(state);
  const unread = unreadChanges(state);
  const fileRows = files.map((f) =>
    toFileRow(state, known, f, judged.covered.get(f.path), judged.aside.has(f.path)),
  );
  const more = {
    ...(unread ? { unread } : {}),
    ...(filesAreAFloor(state) ? { atLeast: true as const } : {}),
  };
  const unneeded = nothingToCheck(fileRows, more);
  // The end of a background task can start a turn nobody asked for: the last request still stands.
  // So it does while the client answers a command itself, unless there is nothing else.
  const asked =
    state.turns.findLast(
      (turn) =>
        turn.prompt && (turn.lastMessage || turn.added || !CLIENT_COMMAND.test(turn.prompt)),
    ) ?? state.turns.findLast((turn) => turn.prompt);

  const baseView: Omit<SessionView, 'grounding'> = {
    strip,
    explained: state.explained,
    verdict: verdict(state, status, verdictActive, judged, attention.length, unneeded),
    report: {
      whatNow,
      editing:
        effectiveActiveCall &&
        (effectiveActiveCall.kind === 'fileEdit' || effectiveActiveCall.kind === 'fileWrite')
          ? effectiveActiveCall.title
          : files[0]?.path,
      ask: asked?.prompt
        ? {
            // Whole: the page shows it in the person's own words. Turn headers have the short form.
            text: [asked.prompt, ...(asked.added ?? []).map((more) => more.text)].join('\n\n'),
            epistemic: 'reported',
            refs: [],
            at: asked.startedAt,
            author: 'user',
          }
        : undefined,
      plan: state.plan.items.map((i) => ({ text: i.text, status: i.status })),
      files: files.map((f) => ({ path: f.path, mark: markOf(f) })),
      runtimeMs: runtime(state, now),
    },
    review: {
      glance:
        attention.length === 0
          ? openReview.length === 0
            ? 'Nothing needs you'
            : `Nothing needs you · ${openReview.length} noted`
          : `${attention.length} item${attention.length === 1 ? '' : 's'} need attention`,
      items: reviewRows,
      groups: groupReview(reviewRows),
      resolvedCount: state.review.length - openReview.length,
    },
    changes: {
      glance: changesGlance(state),
      files: fileRows,
      commands: state.activityOrder
        .map((id) => ownEntry(state.activities, id))
        .filter((a): a is Activity =>
          Boolean(a && a.kind === 'command' && a.input.kind === 'command'),
        )
        .map((a) => toCommandRow(known, a)),
      commits: state.git.commits.map((c) => ({ sha: c.sha, at: c.at, callId: c.callId })),
      ...(unrecorded ? { unrecorded } : {}),
      ...more,
      ...(scratch ? { scratch } : {}),
    },
    verified: {
      glance: verifiedGlance(state, latestVerification),
      runs: verificationRows.slice().reverse(),
      summary: summarizeByMethod(verificationRows),
      byMethod: projectVerification({ history: checks }, lastEditSeq, files.length > 0).byMethod,
      unverifiedFiles: files.filter((f) => uncovered.has(f)).map((f) => f.path),
      ...(judged.uncovered.length > 0 ? { uncoveredBecause: whyUncovered(judged) } : {}),
      ...(mayHaveChanged ? { mayHaveChanged } : {}),
      claims: state.claims.filter((c) => c.kind === 'verification').map((c) => claimLine(c)),
    },
    left,
    turns: state.turns.map((t) => toTurnRow(state, known, t, verificationRows)),
    subagents: Object.values(state.subagents).map(({ rounds, newestCall, ...s }) => {
      const edited = known.editedBy.get(s.id);
      const filesChanged = files
        .filter((f) => f.lastAgentId === s.id || edited?.has(f.path))
        .map((f) => f.path);
      // Without a record of its end, it cannot have outlived the session.
      const over =
        !s.endedAt &&
        (status === 'ended' ||
          (status !== 'working' && status !== 'waiting' && s.background !== true));
      return {
        ...s,
        ...(over ? { endedAt: state.endedAt ?? state.lastEventAt } : {}),
        ...(filesChanged.length > 0 ? { filesChanged } : {}),
      };
    }),
    ingest: {
      warnings: state.counters.ingestWarnings,
      redactions: state.counters.redactions,
      compactions: state.counters.compactions,
    },
    usage:
      state.usage.messages > 0
        ? {
            messages: state.usage.messages,
            inputTokens: state.usage.inputTokens,
            outputTokens: state.usage.outputTokens,
            cacheReadTokens: state.usage.cacheReadTokens,
            cacheWriteTokens: state.usage.cacheWriteTokens,
          }
        : undefined,
  };

  return {
    ...baseView,
    grounding: groundSessionClaimsAndPlan(state, baseView),
  };
}

interface LookedUp {
  turns: Map<string, Turn>;
  /** Calls that ran a check. */
  checks: Set<string>;
  /** Files each agent changed with an edit tool. */
  editedBy: Map<string, Set<string>>;
  claimsOfTurn: Map<string | undefined, Claim[]>;
  /** What may say why a file changed, by its turn or by its subagent, oldest first. */
  reasonsOfTurn: Map<string | undefined, Claim[]>;
  reasonsOfAgent: Map<string, Claim[]>;
  latestEdit: string;
  callsThatEdited: Set<string>;
  /** The files that a check has to cover. */
  judgedFiles: FileState[];
}

/** What the rows of a report look up, gathered in one walk: a session can have thousands of each. */
function lookUp(state: RunState): LookedUp {
  const put = <K, V>(map: Map<K, V[]>, key: K, value: V) => {
    const list = map.get(key);
    if (list) list.push(value);
    else map.set(key, [value]);
  };
  const turns = new Map<string, Turn>();
  for (const turn of state.turns) if (!turns.has(turn.id)) turns.set(turn.id, turn);
  const editedBy = new Map<string, Set<string>>();
  for (const a of Object.values(state.activities)) {
    if (!a?.agentId || a.result?.kind !== 'fileChanges') continue;
    const paths = editedBy.get(a.agentId) ?? new Set();
    for (const change of a.result.changes) paths.add(change.path);
    editedBy.set(a.agentId, paths);
  }
  const claimsOfTurn = new Map<string | undefined, Claim[]>();
  const reasonsOfTurn = new Map<string | undefined, Claim[]>();
  const reasonsOfAgent = new Map<string, Claim[]>();
  for (const claim of state.claims) {
    put(claimsOfTurn, claim.turnId, claim);
    if (claim.kind !== 'approach' && claim.kind !== 'discovery' && claim.kind !== 'status')
      continue;
    if (claim.agentId) put(reasonsOfAgent, claim.agentId, claim);
    else put(reasonsOfTurn, claim.turnId, claim);
  }
  for (const claims of [...reasonsOfTurn.values(), ...reasonsOfAgent.values()])
    claims.sort((a, b) => a.ts.localeCompare(b.ts));
  let latestEdit = '';
  const callsThatEdited = new Set<string>();
  const { scratch, aside } = judgeSession(state);
  const judgedFiles = Object.values(state.files).filter(
    (file) =>
      !scratch.has(file.path) && !aside.has(file.path) && groupOf(state, file) !== 'document',
  );
  for (const file of judgedFiles) {
    if (file.lastChangedAt > latestEdit) latestEdit = file.lastChangedAt;
    callsThatEdited.add(file.lastCallId);
  }
  return {
    turns,
    checks: new Set(state.verifications.map((run) => run.callId)),
    editedBy,
    claimsOfTurn,
    reasonsOfTurn,
    reasonsOfAgent,
    latestEdit,
    callsThatEdited,
    judgedFiles,
  };
}

// ---------------------------------------------------------------------------------------------

function severityRank(s: ReviewItem['severity']): number {
  return s === 'high' ? 3 : s === 'medium' ? 2 : s === 'low' ? 1 : 0;
}

/** The script of the project that ran these tests, when one did. */
const scriptThatPassed = (run: Verification) =>
  run.caveats.includes('scope-unknown') ? scriptOfRun(run.check ?? run.command) : undefined;

function lostTestsSentence(lostTests: readonly FileState[]): string {
  const byKind = new Map<'deleted' | 'moved' | 'renamed' | 'skipped', FileState[]>();
  for (const file of lostTests) {
    const kind = file.gone === true ? 'deleted' : (file.testLost?.kind ?? 'deleted');
    byKind.set(kind, [...(byKind.get(kind) ?? []), file]);
  }
  const parts: string[] = [];
  for (const kind of ['deleted', 'moved', 'renamed', 'skipped'] as const) {
    const group = byKind.get(kind);
    if (!group) continue;
    const [one] = group;
    const name = one?.testLost?.name ?? (one ? basename(one.path) : '');
    if (kind === 'skipped') {
      parts.push(
        group.length === 1
          ? `A test in ${name} was skipped, and no check shows what it tested.`
          : `Tests in ${group.length} test files were skipped, and no check shows what they tested.`,
      );
    } else {
      const noun = one?.testLost?.folder ? 'folder' : 'file';
      const allFolders = group.every((file) => file.testLost?.folder);
      const someFolders = group.some((file) => file.testLost?.folder);
      const plural = allFolders ? 'folders' : someFolders ? 'files and folders' : 'files';
      parts.push(
        group.length === 1
          ? `The test ${noun} ${name} was ${kind}, and no check shows what it tested.`
          : `${group.length} test ${plural} were ${kind}, and no check shows what they tested.`,
      );
    }
  }
  return parts.join(' ');
}

/** Why changed files count as unverified, from the run that says the most about them. */
export function whyUncovered(judged: SessionJudgment): string {
  const { lastPass, subsetPass, unseen, uncovered, refuted, doubted, lostTests } = judged;
  const [lost] = lostTests;
  const isBehind = (file: FileState) => lastPass && beganAfter(lastPass, file);
  if (lost && lostTests.length === uncovered.length && lostTests.every(isBehind))
    return lostTestsSentence(lostTests);
  const [failed] = refuted.values();
  if (failed && refuted.size === uncovered.length)
    return `A check passed and a later one failed: ${describeVerification(failed)}.`;
  const [doubt] = doubted.values();
  if (doubt && doubted.size === uncovered.length)
    return `A check passed, and a later run of it may have failed. ${explainRun(doubt)}`;
  const script = subsetPass && scriptThatPassed(subsetPass);
  if (script) {
    const caveats = subsetPass.caveats.filter((caveat) => caveat !== 'scope-unknown');
    const passed = describeVerification({ ...subsetPass, scope: 'unknown', caveats });
    return `${passed}. ${script} ran them, and what it covers is not known.`;
  }
  if (subsetPass)
    return `${describeVerification(subsetPass)} in a run of only a part. No full run was observed${
      lastPass ? ' after it' : ''
    }.`;
  const unseenWhy =
    unseen && (!lastPass || compareRuns(unseen, lastPass) > 0) && explainRun(unseen);
  if (unseenWhy) return unseenWhy;
  if (!lastPass) return 'No passing test, build or typecheck run was observed in this session.';
  const after = uncovered.filter((file) => !beganAfter(lastPass, file));
  const later = after.length;
  const files = (n: number) => `${n} file${n === 1 ? '' : 's'}`;
  // Which step of one command wrote them is not known, so neither is that they came later.
  if (later > 0 && after.every((file) => file.lastCallId === lastPass.callId))
    return `${files(later)} changed in the same command as the last passing check, maybe after it began (${describeVerification(lastPass)}).`;
  return later > 0
    ? `${files(later)} changed after the last passing check began (${describeVerification(lastPass)}).`
    : `The last passing check ran in another folder (${describeVerification(lastPass)}).`;
}

/** What to add where the run that is named does not cover every file, and other checks do. */
function coveredByOthers(
  state: RunState,
  judged: SessionJudgment,
  pass: Verification,
  counted: number,
): string | undefined {
  const others = [...judged.covered].flatMap(([path, run]) => {
    const file = run === pass ? undefined : ownEntry(state.files, path);
    return file && !coversFile(pass, file, state.cwd) ? [{ file, run }] : [];
  });
  if (others.length === 0) return undefined;
  const untested = others.filter(({ run }) => run.method !== 'test');
  if (pass.method === 'test' && untested.length > 0) {
    const kinds = new Set(untested.map(({ run }) => run.method));
    const only = [
      ...(kinds.has('typecheck') ? ['a type check'] : []),
      ...(kinds.has('build') ? ['a build'] : []),
    ];
    return `No test covers the last change of ${someNames(untested.map(({ file }) => file))}, only ${only.join(' and ')}.`;
  }
  const n = counted - others.length;
  return `It covers ${n} of ${counted} files changed, other checks the rest.`;
}

/** How long the agent worked: the turns, without the hours between them. */
function runtime(state: RunState, now: number): number | undefined {
  if (!state.startedAt) return undefined;
  const last = state.lastEventAt ? Date.parse(state.lastEventAt) : now;
  if (state.turns.length === 0) return Math.max(0, last - Date.parse(state.startedAt));
  const said = new Map<string, string>();
  if (state.turns.some((turn) => turn.endInferred))
    for (const { turnId, ts } of state.claims)
      if (turnId !== undefined && ts > (said.get(turnId) ?? '')) said.set(turnId, ts);
  let total = 0;
  for (const turn of state.turns) {
    const end = turn.endInferred ? lastSeenIn(state, turn, said.get(turn.id)) : turn.endedAt;
    total += Math.max(0, (end ? Date.parse(end) : last) - Date.parse(turn.startedAt));
  }
  return total;
}

/**
 * A turn that was cut off ends on record when the next one starts, which can be weeks later. What a
 * helper still did after that is time of the next one.
 */
function lastSeenIn(state: RunState, turn: Turn, said = ''): string {
  let last = said > turn.startedAt ? said : turn.startedAt;
  for (const id of turn.activityIds) {
    const a = ownEntry(state.activities, id);
    // A call without a result was given its end by the next turn too.
    const at = a?.status === 'unknown' ? a.startedAt : (a?.endedAt ?? a?.startedAt);
    if (at !== undefined && at > last) last = at;
  }
  return turn.endedAt !== undefined && turn.endedAt < last ? turn.endedAt : last;
}

function countAfter(files: FileState[], at: string | undefined): number {
  return at === undefined ? files.length : files.filter((f) => f.lastChangedAt > at).length;
}

/** A test run says the most, so it is named before a typecheck that ran after it. */
function passToName({ covered, lastPass }: SessionJudgment): Verification | undefined {
  const covering = [...new Set(covered.values())];
  return (
    newestRun(covering.filter((run) => run.method === 'test')) ?? newestRun(covering) ?? lastPass
  );
}

/**
 * The single derived answer, by rules in priority order: a blocked agent outranks a failing
 * check, which outranks work in progress, which outranks unverified edits, which outranks a
 * pass. Every branch reports its own epistemic class, so an inferred pass never reads like an
 * observed one.
 */
function verdict(
  state: RunState,
  status: SessionStatus,
  active: { title: string; startedAt: string; refs: string[] } | undefined,
  judged: SessionJudgment,
  attention: number,
  unneeded: NothingToCheck | undefined,
): VerdictView {
  const files = Object.values(state.files).filter((file) => !judged.scratch.has(file.path));
  const changed = countChanges(state).files;
  const noun = (n: number) => `${n} file${n === 1 ? '' : 's'}`;
  const atLeast = filesAreAFloor(state);
  const all = (n: number) => countOfFiles(n, atLeast);
  const begins = (text: string) => text.replace(/^a/, 'A');

  if (status === 'waiting' && state.waiting)
    return {
      // An answer leaves no record, so an approved command that still runs looks the same.
      headline:
        state.waiting.kind === 'permission' ? 'Asked for your permission' : 'Waiting for you',
      tone: 'attention',
      // A question the classifier read in the agent's message is the agent's word, not an event.
      epistemic: waitingEpistemic(state.waiting),
      because:
        state.waiting.kind === 'permission'
          ? `No result yet: ${state.waiting.summary}`
          : state.waiting.summary,
      at: state.waiting.since,
      refs: [],
    };

  const [failure] = judged.failures;
  if (failure) {
    const since = countAfter(
      files.filter((file) => !judged.documents.includes(file)),
      failure.at,
    );
    return {
      headline: describeVerification(failure),
      tone: 'fail',
      epistemic: failure.outcomeEpistemic,
      because:
        judged.subsetPass &&
        judged.subsetPass.method === failure.method &&
        compareRuns(judged.subsetPass, failure) > 0
          ? scriptThatPassed(judged.subsetPass)
            ? 'A script of the project passed since, and what it covers is not known.'
            : 'A subset passed since. No full run was observed.'
          : since > 0
            ? `${noun(since)} changed after this check, so it may be out of date.`
            : explainRun(failure),
      at: failure.at,
      refs: [failure.callId],
    };
  }

  if (status === 'working' && active)
    return {
      headline: active.title,
      tone: 'working',
      epistemic: 'observed',
      because: changed > 0 ? `${changesGlance(state)} so far.` : undefined,
      at: active.startedAt,
      refs: active.refs,
    };

  const open = judged.uncovered.length;
  const named =
    files.length > 0 && files.every((file) => file.inferred)
      ? files.every((file) => file.shared)
        ? `The file${files.length === 1 ? '' : 's'} changed while another session worked in the same folder.`
        : `The file${files.length === 1 ? ' is' : 's are'} named by commands, no record shows the change.`
      : undefined;
  const counted = changed - judged.aside.size;
  if (changed > 0 && open > 0)
    return {
      headline:
        open < files.length
          ? `${open} of ${all(files.length)} changed, unverified`
          : `${begins(all(changed))} changed, unverified`,
      tone: 'attention',
      epistemic: named ? 'inferred' : 'observed',
      because: named ? `${whyUncovered(judged)} ${named}` : whyUncovered(judged),
      at: judged.lastPass?.at,
      refs: judged.lastPass ? [judged.lastPass.callId] : [],
    };

  const { unsettled } = judged;
  if (unsettled)
    return {
      headline: describeVerification(unsettled),
      tone: 'attention',
      epistemic: unsettled.outcomeEpistemic,
      because: explainRun(unsettled),
      at: unsettled.at,
      refs: [unsettled.callId],
    };

  const pass = passToName(judged);
  const notes = pass ? judged.documents.filter((file) => !beganAfter(pass, file)) : [];
  const later = pass && unreadAfter(state, pass);
  const beyond = pass && coveredByOthers(state, judged, pass, counted);
  if (pass)
    return {
      headline: describeVerification(pass),
      tone: 'pass',
      epistemic: pass.outcomeEpistemic,
      because: beyond
        ? beyond
        : later
          ? later
          : changed > 0 && pass.method !== 'test'
            ? `${pass.method === 'typecheck' ? 'Types checked' : 'Built'} after the last edit, ${
                ofTheFiles(state.verifications).some((run) => run.method === 'test')
                  ? 'no full test run covers it'
                  : 'no test run was seen'
              }.`
            : pass.caveats.includes('exit-inferred')
              ? explainRun(pass)
              : notes.length > 0
                ? `${
                    counted === 0
                      ? `No code ${atLeast ? 'change is known' : 'changed'}.`
                      : `Ran after the last code change${atLeast ? ' that is known' : ''}.`
                  } ${someNames(notes)} changed later.`
                : changed > 0
                  ? atLeast
                    ? `Ran after the last change that is known. ${begins(all(counted))} changed.`
                    : `Ran after the last of ${noun(counted)} changed.`
                  : undefined,
      at: pass.at,
      refs: [pass.callId],
    };

  if (attention > 0)
    return {
      headline: `${attention} thing${attention === 1 ? '' : 's'} need${attention === 1 ? 's' : ''} you`,
      tone: 'attention',
      epistemic: 'inferred',
      refs: [],
    };

  const seen =
    state.verifications.length === 0
      ? 'No checks were observed in this session.'
      : ((judged.unseen && explainRun(judged.unseen)) ??
        'No check was observed that covers the changed files.');
  if (changed > 0)
    return {
      headline: `${begins(all(changed))} changed`,
      tone: 'neutral',
      epistemic: 'observed',
      because: named ? `${seen} ${named}` : (unneeded?.because ?? seen),
      refs: [],
    };

  if (state.turns.length === 0)
    return { headline: 'Nothing recorded yet', tone: 'neutral', epistemic: 'observed', refs: [] };
  const unrecorded = unrecordedChanges(state);
  return {
    headline: unrecorded ? 'No edits recorded' : 'No files changed',
    tone: 'neutral',
    epistemic: 'observed',
    because: unrecorded,
    refs: [],
  };
}

/** Why a session without an edit may still have changed files, or undefined when nothing says so. */
export function unrecordedChanges(state: RunState): string | undefined {
  if (countChanges(state).files > 0) return undefined;
  const dirty = state.git.newlyDirty ?? 0;
  if (dirty > 0)
    return `No edits recorded by edit tools. Git shows ${dirty} changed file${dirty === 1 ? '' : 's'}.`;
  const commits = state.git.commits.length;
  if (commits > 0)
    return `No edits recorded by edit tools. The session made ${commits} commit${commits === 1 ? '' : 's'}.`;
  const unread = unreadPrograms(state);
  if (unread) {
    const sure = state.unreadChanges?.some(({ path, guess }) => path === undefined && !guess);
    return `No edits recorded by edit tools. Commands ran that ${
      sure ? 'change files without naming them' : 'may have changed files'
    }: ${unread}.`;
  }
  const unseen = unseenChanges(state);
  const signs = signsOfMore(state).join(' ');
  if (unseen.length === 0) return signs ? `No edits recorded by edit tools. ${signs}` : undefined;
  return `No edits recorded by edit tools. ${
    unseen.some(({ tool }) => tool) ? 'Tools' : 'Commands'
  } ran that may have changed files: ${someOf(unseen)}.`;
}

/** The lines of a change as `+3 -1`. Undefined when nothing says them, which is not `+0 -0`. */
export function lineDelta(
  counts: { linesAdded: number; linesRemoved: number; linesUnknown?: true },
  minus = '-',
): string | undefined {
  if (counts.linesAdded + counts.linesRemoved === 0) return undefined;
  return `${counts.linesUnknown ? 'at least ' : ''}+${counts.linesAdded} ${minus}${counts.linesRemoved}`;
}

/** Said of a file whose name comes only from the words of a command. */
export const NAMED_BY_A_COMMAND = 'named by a command';
export const CHANGED_BESIDE_ANOTHER = 'changed while another session worked here';

/** Why a file may not be the work of the agent, where no record of its own says that it is. */
export function sourceOf(file: Pick<FileRow, 'inferred' | 'shared'>): string | undefined {
  if (file.shared) return CHANGED_BESIDE_ANOTHER;
  return file.inferred ? NAMED_BY_A_COMMAND : undefined;
}

type LineCounts = { linesAdded: number; linesRemoved: number; linesUnknown?: true };

/** The lines of several changes together. A floor as soon as one of them is not known. */
export function totalLines(counts: ReadonlyArray<LineCounts>): LineCounts {
  return {
    linesAdded: counts.reduce((sum, c) => sum + c.linesAdded, 0),
    linesRemoved: counts.reduce((sum, c) => sum + c.linesRemoved, 0),
    ...(counts.some((c) => c.linesUnknown) ? { linesUnknown: true as const } : {}),
  };
}

const nameOf = (file: { path: string }) => file.path.slice(file.path.lastIndexOf('/') + 1);

/** Names two files and counts the rest. */
function someNames(files: ReadonlyArray<{ path: string }>): string {
  const more = files.length - 2;
  const names = files.slice(0, 2).map(nameOf);
  if (more > 0) return `${names.join(', ')} and ${more} more`;
  return names.join(' and ');
}

/** The one line for files that are not counted. */
function scratchLine(state: RunState, scratch: ReadonlySet<string>): Line | undefined {
  const files = [...scratch].flatMap((path) => ownEntry(state.files, path) ?? []);
  if (files.length === 0) return undefined;
  const newest = files.sort((a, b) => b.lastChangeSeq - a.lastChangeSeq);
  return {
    text: `${files.length} scratch file${files.length === 1 ? '' : 's'} not counted: ${someNames(newest)}.`,
    epistemic: 'inferred',
    refs: newest.slice(0, 8).map((file) => file.lastCallId),
  };
}

/** How many files changed: `3 files`, or `at least 3 files` where commands may have changed more. */
function countOfFiles(count: number, atLeast: boolean | undefined): string {
  return `${atLeast ? 'at least ' : ''}${count} file${count === 1 ? '' : 's'}`;
}

/** Some of these programs, each once, the newest first. */
function someOf(open: ReadonlyArray<{ what: string }>): string {
  const programs = [...new Set(open.map(({ what }) => what).reverse())];
  const more = programs.length - 3;
  return `${programs.slice(0, 3).join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
}

/** The programs that changed files without naming them. */
function unreadPrograms(state: RunState): string | undefined {
  const open = (state.unreadChanges ?? []).filter(({ path }) => path === undefined);
  return open.length > 0 ? someOf(open) : undefined;
}

/** What says that more files may have changed than the session knows. */
function unreadChanges(state: RunState): Line | undefined {
  if (countChanges(state).files === 0) return undefined;
  const open: UnseenChange[] = (state.unreadChanges ?? []).filter(({ path }) => path === undefined);
  const known = new Set(open.map(({ callId }) => callId));
  const unseen = onlyDocuments(state)
    ? unseenChanges(state).filter(({ callId }) => !known.has(callId))
    : [];
  const all = [...open, ...unseen];
  const count =
    (state.counters.unreadChanges ?? 0) + new Set(unseen.map(({ callId }) => callId)).size;
  const kind = unseen.some(({ tool }) => tool) ? 'tool' : 'command';
  const text = [
    all.length > 0 &&
      `${count === 1 ? `A ${kind}` : `${count} ${kind}s`} may have changed more files: ${someOf(all)}.`,
    ...(onlyDocuments(state) ? signsOfMore(state) : []),
  ];
  if (!text.some(Boolean)) return undefined;
  return {
    text: text.filter(Boolean).join(' '),
    epistemic: 'inferred',
    refs: [...new Set(all.map(({ callId }) => callId))].slice(-16),
  };
}

/** What commands may have changed after a run began, by their words alone: any file, or this one. */
function unreadAfter(state: RunState, run: Verification, only?: string): string | undefined {
  const after = (state.unreadChanges ?? []).filter(
    ({ at, seq, callId, place, path }) =>
      (only === undefined || path === undefined || path === only) &&
      !beganAfter(run, {
        lastChangedAt: at,
        lastChangeSeq: seq,
        lastCallId: callId,
        lastChangePlace: place,
      }),
  );
  const program = after.findLast(({ path }) => path === undefined)?.what;
  if (program)
    return `${program.replace(/^a /, 'A ')} ran after this check and may have changed files.`;
  const paths = new Set(after.flatMap(({ path }) => path ?? []));
  if (only === undefined)
    for (const file of Object.values(state.files))
      if (file.inferred && !beganAfter(run, file)) paths.add(file.path);
  const [path] = paths;
  if (path === undefined) return undefined;
  const more = paths.size - 1;
  return `A command may have changed ${path.slice(path.lastIndexOf('/') + 1)}${
    more > 0 ? ` and ${more} more file${more === 1 ? '' : 's'}` : ''
  } after this check.`;
}

/** Whether a file is still there is not told by a check that passes without it. */
function mayBeGone(state: RunState, file: FileState): string | undefined {
  return fateOf(state, file) || wentWithFolder(state, file)
    ? `A command may have moved or removed ${basename(file.path)}.`
    : undefined;
}

/** A changed file that a check should have covered and did not. */
export function isUnchecked(file: Pick<FileRow, 'verifiedAfter' | 'aside'>): boolean {
  return !file.verifiedAfter && !file.aside;
}

/** The files that a check has covered or should have. A document changed later is none of them. */
export function checkableFiles<T extends Pick<FileRow, 'aside' | 'verifiedAfter'>>(
  files: ReadonlyArray<T>,
): T[] {
  return files.filter((file) => file.verifiedAfter || !file.aside);
}

/** What is to say about the files that no check covers and none has to. */
export function besideChecks(files: ReadonlyArray<FileRow>): string | undefined {
  const left = files.filter((file) => file.aside && !file.verifiedAfter);
  const says = [CHANGED_BESIDE_ANOTHER, NAMED_BY_A_COMMAND, undefined].flatMap((source) => {
    const those = left.filter((file) => sourceOf(file) === source);
    if (those.length === 0) return [];
    return source
      ? `${someNames(those)}: ${source}, and no recorded check covers ${those.length === 1 ? 'it' : 'them'}.`
      : `${someNames(those)} changed later.`;
  });
  return says.length > 0 ? says.join(' ') : undefined;
}

/**
 * What is to say behind checks that passed: the files they do not cover, and what a command may have
 * changed since. A file that only the command names is in both and is said once.
 */
export function besidePass(
  view: Pick<SessionView, 'verified'>,
  files: ReadonlyArray<FileRow>,
): string | undefined {
  const beside = besideChecks(files);
  const said =
    beside?.includes(NAMED_BY_A_COMMAND) &&
    !files.some((file) => file.verifiedAfter && file.mayHaveChanged);
  return (
    [beside, said ? undefined : view.verified.mayHaveChanged].filter(Boolean).join(' ') || undefined
  );
}

interface NothingToCheck {
  /**
   * What is known: that `only` documents changed, that `documents` changed and commands may have
   * changed more, or, where only their words name the files, no change at all.
   */
  known: 'only' | 'documents' | 'none';
  because: string;
}

/**
 * What to say where no check has to cover any of the changed files. The one place that decides
 * whether this is an all-clear: it is none as soon as a command may have changed more.
 */
export function nothingToCheck(
  files: ReadonlyArray<FileRow>,
  { atLeast, unread }: Pick<SessionView['changes'], 'atLeast' | 'unread'>,
): NothingToCheck | undefined {
  if (files.length === 0 || checkableFiles(files).length > 0) return undefined;
  const named = files.filter(sourceOf);
  if (!atLeast && named.length === 0)
    return {
      known: 'only',
      because: 'Only documents changed, and no check has to cover them.',
    };
  const recorded = named.length < files.length;
  const because = [
    recorded
      ? 'Only documents are known to have changed.'
      : 'No check was observed that covers the changed files.',
    besideChecks(named),
    unread?.text,
  ];
  return {
    known: recorded ? 'documents' : 'none',
    because: because.filter(Boolean).join(' '),
  };
}

function claimLine(c: Claim): Line {
  return {
    text: c.text,
    epistemic: 'reported',
    refs: [c.id],
    at: c.ts,
    author: c.agentId ? 'subagent' : 'agent',
  };
}

/**
 * The agent's own account of what it is doing. Derived facts belong in `verdict` and the
 * counters; this is narration, always attributed and quoted by the client. Empty means the
 * agent has said nothing yet — the client omits the row rather than printing a placeholder.
 *
 * This is the one place a claim below the threshold is still shown, and it is allowed because of
 * what it asserts: "the agent said this", under no heading and with no kind. That is true of any
 * claim. It is also why the line carries no facet — the same sentence appearing here and under a
 * heading one screen away, each with its own `record` link to the same event, is what made How
 * print What's sentence verbatim.
 */
function whatLines(
  state: RunState,
  active: Activity | undefined,
  turn: Turn | undefined,
  files: FileState[],
  status: SessionStatus,
): Line[] {
  const lines: Line[] = [];
  if (status === 'working' && turn) {
    // Between tool calls: the agent's most recent narration for this turn.
    const latest = [...state.claims]
      .reverse()
      .find((c) => c.turnId === turn.id && !c.agentId && c.kind !== 'question');
    if (latest)
      lines.push({
        text: latest.text,
        epistemic: 'reported',
        refs: [latest.id],
        at: latest.ts,
        author: 'agent',
      });
    else if (turn.headline)
      lines.push({
        text: turn.headline,
        epistemic: 'reported',
        refs: [],
        at: turn.startedAt,
        author: 'agent',
      });
    else
      lines.push({
        text: `Working on: ${clip(turn.prompt, 140)}`,
        epistemic: 'reported',
        refs: [],
        at: turn.startedAt,
        author: 'user',
      });
  } else if (turn?.lastMessage) {
    /*
     * The turn is over, so the statement is the agent's report on it. A `summary` claim is that
     * report by definition; failing one, the message's opening line is what a reader would read
     * first. Taking the *last* claim of any kind was neither — on a final message that ends by
     * naming what is left, it printed the leftover as the account of what happened.
     */
    const c = state.claims
      .filter((k) => k.turnId === turn.id && k.phase === 'final' && k.kind === 'summary')
      .pop();
    lines.push({
      text: c?.text ?? headlineOf(turn.lastMessage, 300),
      epistemic: 'reported',
      refs: c ? [c.id] : [],
      at: turn.endedAt,
      author: 'agent',
    });
  } else if (turn?.latest ?? turn?.headline) {
    lines.push({
      text: turn?.latest ?? turn?.headline ?? '',
      epistemic: 'reported',
      refs: [],
      at: turn?.startedAt,
      author: 'agent',
    });
  }
  const recent = files.slice(0, 6);
  if (active === undefined && recent.length > 0)
    lines.push({
      text: `Recently: ${recent.map((f) => basename(f.path)).join(', ')}`,
      epistemic: 'observed',
      refs: recent.map((f) => f.lastCallId),
    });
  const commits = state.git.commits;
  if (commits.length > 0)
    lines.push({
      text: `${commits.length} commit${commits.length === 1 ? '' : 's'}: ${commits.map((c) => (c.sha ? shortSha(c.sha) : 'id not shown in the output')).join(', ')}`,
      epistemic: 'observed',
      refs: commits.map((c) => c.callId ?? '').filter(Boolean),
    });
  return lines;
}

function changesGlance(state: RunState): string {
  const c = state.counters;
  const { files, ...counts } = countChanges(state);
  const lines = lineDelta({ ...c, ...counts }, '−');
  const parts: string[] = [];
  parts.push(
    files === 0
      ? unrecordedChanges(state)
        ? 'No edits recorded'
        : 'No files changed'
      : `${countOfFiles(files, filesAreAFloor(state)).replace(/^a/, 'A')} changed${lines ? ` (${lines})` : ''}`,
  );
  if (c.commands > 0) parts.push(`${c.commands} command${c.commands === 1 ? '' : 's'}`);
  if (state.git.commits.length > 0)
    parts.push(`${state.git.commits.length} commit${state.git.commits.length === 1 ? '' : 's'}`);
  return parts.join(' · ');
}

/** On what all checks ran where none of them looked at the files as they are. */
function whereApart({ verifications }: RunState): string {
  const has = (kind: string) => verifications.some(({ aside }) => aside?.kind === kind);
  const isAll = (kind: string) => verifications.every(({ aside }) => aside?.kind === kind);
  if (isAll('stash')) return 'while the changes were stashed';
  if (isAll('other')) return 'on another branch or commit';
  if (verifications.every(({ trial }) => trial !== undefined)) return 'on a temporary change';
  const kinds: string[] = [];
  if (has('stash')) kinds.push('while the changes were stashed');
  if (has('other')) kinds.push('on another branch or commit');
  if (verifications.some(({ trial }) => trial !== undefined)) kinds.push('on a temporary change');
  return kinds.length > 0 ? kinds.join(' or ') : 'on a temporary change';
}

function verifiedGlance(state: RunState, latest: VerificationRow | undefined): string {
  if (!latest && state.verifications.length > 0) return `Checks ran only ${whereApart(state)}`;
  if (!latest) return countChanges(state).files > 0 ? 'No checks observed' : 'No checks yet';
  return `${latest.label}${latest.stale ? ' (before latest changes)' : ''}`;
}

/**
 * The latest readable run of each method, in the order the methods were first run, with a count of
 * anything later that could not be read. `rows` is in run order, oldest first.
 */
function summarizeByMethod(rows: VerificationRow[]): VerificationSummaryRow[] {
  const chosen = new Map<string, VerificationSummaryRow>();
  for (const r of rows) {
    const held = chosen.get(r.method);
    if (r.outcome === 'unknown') {
      // Nothing readable yet: hold the latest run so the method is still named. Otherwise it only
      // records that a later run said nothing.
      if (!held) chosen.set(r.method, { ...r, laterUnreadable: 0 });
      else if (held.outcome !== 'unknown') held.laterUnreadable += 1;
      else chosen.set(r.method, { ...r, laterUnreadable: 0 });
      continue;
    }
    chosen.set(r.method, { ...r, laterUnreadable: 0 });
  }
  return [...chosen.values()];
}

export function methodStatus(
  history: ReadonlyArray<Verification>,
  method: Verification['method'],
  lastEditSeq: number,
  hasFiles: boolean,
): MethodStatus {
  const runs = history.filter((v) => v.method === method);
  // A run nobody saw end says nothing about the runs before it.
  const last =
    openFailures(runs)[0] ??
    newestRun(runs.filter((run) => run.outcome !== 'unknown')) ??
    newestRun(runs);
  if (!last) {
    return {
      status: hasFiles ? 'unverified' : 'none',
      stale: false,
      runs: 0,
    };
  }
  const stale = Boolean(last.stale) || (hasFiles && lastEditSeq > last.seq);
  const passed = last.outcome === 'pass' && last.scope !== 'partial' && !stale;
  const status: MethodStatus['status'] =
    last.outcome === 'fail' || last.outcome === 'partial'
      ? 'failed'
      : passed
        ? 'passed'
        : 'unverified';
  return {
    status,
    outcome: last.outcome,
    passed,
    stale,
    lastSeq: last.seq,
    lastRunAt: last.timestamp ?? last.at,
    command: last.command,
    summary: last.summary ?? describeVerification(last),
    runs: runs.length,
  };
}

export function projectVerification(
  verifications: ReadonlyArray<Verification> | { history: ReadonlyArray<Verification> },
  lastEditSeq = 0,
  hasFiles = false,
): VerificationProjection {
  const history = Array.isArray(verifications)
    ? verifications
    : (verifications as { history: ReadonlyArray<Verification> }).history;
  return {
    byMethod: {
      test: methodStatus(history, 'test', lastEditSeq, hasFiles),
      typecheck: methodStatus(history, 'typecheck', lastEditSeq, hasFiles),
      lint: methodStatus(history, 'lint', lastEditSeq, hasFiles),
      build: methodStatus(history, 'build', lastEditSeq, hasFiles),
      design: methodStatus(history, 'design', lastEditSeq, hasFiles),
    },
  };
}

function toVerificationRow(state: RunState, known: LookedUp, v: Verification): VerificationRow {
  const turn = v.turnId ? known.turns.get(v.turnId) : undefined;
  // One that began after the newest edit saw them all.
  const sawAll = (v.startedAt ?? v.at) > known.latestEdit && !known.callsThatEdited.has(v.callId);
  const agentId = ownEntry(state.activities, v.callId)?.agentId;
  const note = explainRun(v);
  // `check-session --json` and the tool for agents hand this row on, and that form is published.
  const { answer: _answer, ...exit } = v.exit;
  return {
    id: v.id,
    callId: v.callId,
    ...(v.startedAt === undefined ? {} : { startedAt: v.startedAt }),
    ...(v.startSeq === undefined ? {} : { startSeq: v.startSeq }),
    at: v.at,
    seq: v.seq,
    label: describeVerification(v),
    method: v.method,
    runner: v.runner,
    outcome: v.outcome,
    counts: v.counts,
    scope: v.scope,
    exit,
    epistemic: v.outcomeEpistemic,
    caveats: v.caveats,
    // Judged from the files, so a run that is recorded after the edit it missed is stale as well.
    stale: v.stale || (!sawAll && known.judgedFiles.some((file) => !beganAfter(v, file))),
    command: v.command,
    ...(v.check ? { check: v.check } : {}),
    ...(v.folder === undefined ? {} : { folder: v.folder }),
    ...(v.others ? { others: v.others } : {}),
    ...(v.place === undefined ? {} : { place: v.place }),
    ...(note ? { note } : {}),
    ...(v.summary ? { summary: v.summary } : {}),
    ...(v.visualObservation ? { visualObservation: v.visualObservation } : {}),
    failureExcerpt: v.failureExcerpt,
    turnIndex: turn?.index,
    ...(agentId ? { agentId } : {}),
  };
}

function toReviewRow(r: ReviewItem): ReviewRow {
  return {
    id: r.id,
    rule: r.rule,
    severity: r.severity,
    label: r.label,
    instance: r.instance,
    summary: r.summary,
    detail: r.detail,
    refs: r.refs,
    createdAt: r.createdAt,
    epistemic: r.epistemic,
  };
}

/**
 * Rows to groups: one per rule, worst severity first and most recent within that, with identical
 * occurrences folded. Order is preserved from the already-sorted rows, so a group's position is
 * that of its most alarming member.
 */
function groupReview(rows: ReviewRow[]): ReviewGroup[] {
  const groups = new Map<string, ReviewGroup>();
  for (const row of rows) {
    const g = groups.get(row.rule);
    if (!g) {
      groups.set(row.rule, {
        rule: row.rule,
        label: row.label,
        severity: row.severity,
        occurrences: 1,
        items: [{ ...row, repeats: 1 }],
        createdAt: row.createdAt,
      });
      continue;
    }
    g.occurrences++;
    if (severityRank(row.severity) > severityRank(g.severity)) g.severity = row.severity;
    if (row.createdAt > g.createdAt) g.createdAt = row.createdAt;
    // Fold by what the reader would actually see repeated. A rule with no instance text (one
    // sentence, e.g. "3 files changed since the last passing check") folds on the label.
    const key = row.instance ?? row.label;
    const same = g.items.find((i) => (i.instance ?? i.label) === key);
    if (same) same.repeats++;
    else g.items.push({ ...row, repeats: 1 });
  }
  return [...groups.values()];
}

function toFileRow(
  state: RunState,
  known: LookedUp,
  f: FileState,
  coveredBy: Verification | undefined,
  aside: boolean,
): FileRow {
  const turnIndexes = f.turnIds
    .map((id) => known.turns.get(id)?.index)
    .filter((i): i is number => i !== undefined);
  const lastTurnId = f.turnIds[f.turnIds.length - 1];
  const reason = lastTurnId ? nearestReason(state, known, lastTurnId, f) : undefined;
  const verificationLevel: 'test' | 'static-check' | 'none' =
    coveredBy === undefined ? 'none' : coveredBy.method === 'test' ? 'test' : 'static-check';
  // That it may be gone says more than that a command ran after its check.
  const mayHaveChanged =
    mayBeGone(state, f) ?? (coveredBy && unreadAfter(state, coveredBy, f.path));
  return {
    path: f.path,
    changeCount: f.changeCount,
    linesAdded: f.linesAdded,
    linesRemoved: f.linesRemoved,
    kinds: f.kinds,
    firstChangedAt: f.firstChangedAt,
    lastChangedAt: f.lastChangedAt,
    lastChangeSeq: f.lastChangeSeq,
    ...(f.lastChangePlace === undefined ? {} : { lastChangePlace: f.lastChangePlace }),
    ...(f.linesUnknown ? { linesUnknown: true as const } : {}),
    ...(f.inferred ? { inferred: true as const } : {}),
    ...(f.shared ? { shared: true as const } : {}),
    ...(aside ? { aside: true as const } : {}),
    lastCallId: f.lastCallId,
    lastAgentId: f.lastAgentId,
    verifiedAfter: coveredBy !== undefined,
    verifiedBy: coveredBy ? describeVerification(coveredBy) : undefined,
    verificationLevel,
    ...(mayHaveChanged ? { mayHaveChanged } : {}),
    turnIndexes,
    reason,
  };
}

/**
 * Nearest preceding narration by time (attributed, inferred binding). Files changed by a
 * subagent are explained by that subagent's own narration or its delegation description.
 */
function nearestReason(
  state: RunState,
  known: LookedUp,
  turnId: string,
  f: FileState,
): Line | undefined {
  const lane = f.lastAgentId;
  const said = lane ? known.reasonsOfAgent.get(lane) : known.reasonsOfTurn.get(turnId);
  const candidates = said?.filter((c) => c.ts <= f.lastChangedAt) ?? [];
  const name = basename(f.path).replace(/\.[^.]+$/, '');
  const mention = candidates.findLast((c) => name.length > 2 && c.text.includes(name));
  // The nearest words may be about another file. Then no reason was recorded for this one.
  const nearest = candidates[candidates.length - 1];
  const pick = mention ?? (nearest && !namesAFile(nearest.text) ? nearest : undefined);
  if (pick)
    return {
      text: pick.text,
      epistemic: 'reported',
      refs: [pick.id],
      at: pick.ts,
      author: lane ? 'subagent' : 'agent',
    };
  if (lane) {
    const sub = ownEntry(state.subagents, lane);
    if (sub?.description)
      return {
        text: `Subagent: ${sub.description}`,
        epistemic: 'observed',
        refs: [],
        at: sub.startedAt,
        author: 'subagent',
      };
  }
  return undefined;
}

function toCommandRow(known: LookedUp, a: Activity): CommandRow {
  const input = a.input.kind === 'command' ? a.input : undefined;
  const turn = a.turnId ? known.turns.get(a.turnId) : undefined;
  return {
    callId: a.callId,
    command: input?.command ?? a.title,
    description: input?.description,
    at: a.startedAt,
    status: a.status,
    exit: a.exit,
    durationMs: a.durationMs,
    isVerification: known.checks.has(a.callId),
    turnIndex: turn?.index,
    agentId: a.agentId,
  };
}

function leftSection(state: RunState): SessionView['left'] {
  const items: LeftRow[] = [];
  for (const i of state.plan.items) {
    if (i.status === 'pending' || i.status === 'in_progress')
      items.push({
        id: `plan:${i.id}`,
        text: i.text,
        status: i.status,
        epistemic: 'planned',
        source: 'plan',
        refs: [],
      });
  }
  const failing = openFailures(state.verifications);
  for (const v of failing) {
    items.push({
      id: `verification:${v.id}`,
      text: describeVerification(v),
      status: 'failing',
      epistemic: v.outcomeEpistemic,
      source: 'verification',
      refs: [v.callId],
    });
  }
  const lastTurn = state.turns[state.turns.length - 1];
  /*
   * `looksLikeTask` used to be applied here, and only here, while the change log took the same
   * claims ungated. It is the classifier's `remaining` rule now, so a claim that reaches this
   * point is already shaped like a task and the gate is not repeated: a filter re-applied at the
   * point of use is how the same defect came to be fixed in four places and fixed nowhere.
   */
  const remainingClaims = state.claims.filter(
    (c) => c.kind === 'remaining' && !c.agentId && (!lastTurn || c.turnId === lastTurn.id),
  );
  for (const c of remainingClaims.slice(-8))
    items.push({
      id: `claim:${c.id}`,
      text: c.text,
      status: 'reported',
      epistemic: 'reported',
      source: 'agent',
      refs: [c.id],
    });
  const parts: string[] = [];
  if (state.plan.items.length > 0) parts.push(planState(state.plan.items));
  if (failing.length > 0)
    parts.push(`${failing.length} failing check${failing.length === 1 ? '' : 's'}`);
  if (remainingClaims.length > 0)
    parts.push(
      `${remainingClaims.length} item${remainingClaims.length === 1 ? '' : 's'} agent says remain`,
    );
  return {
    glance: parts.length
      ? parts.join(' · ')
      : items.length === 0
        ? 'Nothing recorded as remaining'
        : `${items.length} remaining`,
    items,
    planExplanation: state.plan.explanation,
  };
}

function toTurnRow(
  state: RunState,
  known: LookedUp,
  t: Turn,
  verificationRows: VerificationRow[],
): TurnRow {
  const { scratch } = judgeSession(state);
  const checks = new Set(t.verificationIds);
  const activities = t.activityIds
    .map((id) => ownEntry(state.activities, id))
    .filter((a): a is Activity => Boolean(a));
  let linesAdded = 0;
  let linesRemoved = 0;
  for (const a of activities) {
    const recorded = a.result?.kind === 'command' ? a.result.changed : undefined;
    const changes = a.result?.kind === 'fileChanges' ? a.result.changes : recorded?.files;
    if (changes && !recorded?.shared)
      for (const c of changes) {
        if (scratch.has(knownName(state, c.path))) continue;
        linesAdded += c.linesAdded;
        linesRemoved += c.linesRemoved;
      }
  }
  return {
    id: t.id,
    index: t.index,
    // A turn header is a label, not the message. A first prompt can be a long briefing document, so
    // laying it into the flow whole would open the visualization with a wall of instructions.
    prompt: clip(t.prompt, 120),
    headline: t.headline,
    startedAt: t.startedAt,
    endedAt: t.endedAt,
    startSeq: t.startSeq,
    endSeq: t.endSeq,
    outcome: t.outcome,
    lastMessage: t.lastMessage,
    activityCount: activities.length,
    files: scratch.size > 0 ? t.filesTouched.filter((path) => !scratch.has(path)) : t.filesTouched,
    linesAdded,
    linesRemoved,
    ...(t.filesTouched.some((path) => ownEntry(state.files, path)?.linesUnknown)
      ? { linesUnknown: true as const }
      : {}),
    verifications: checks.size === 0 ? [] : verificationRows.filter((v) => checks.has(v.id)),
    activities: activities.map((a) => ({
      callId: a.callId,
      kind: a.kind,
      title: a.title,
      toolName: a.toolName,
      startedAt: a.startedAt,
      durationMs: a.durationMs,
      status: a.status,
      agentId: a.agentId,
      isVerification: checks.has(a.callId),
      exit: a.exit,
      eventIds: a.eventIds,
    })),
    claims: (known.claimsOfTurn.get(t.id) ?? []).map(claimLine),
  };
}
