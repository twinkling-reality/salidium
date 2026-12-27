import type {
  CanvasBlock,
  Epistemic,
  ExitStatus,
  FileChangeKind,
  GitOperation,
  Hunk,
  PlanItem,
  ProviderId,
  SessionStatus,
  ToolFailureCause,
  ToolInput,
  ToolKind,
  ToolResult,
} from '@salidium/protocol';
import type { GitMove } from '../shell/changes.ts';
import type { CommandWrite, CommandWrites } from '../shell/commandWrites.ts';
import type { CommandReading } from '../verification/classifyCommand.ts';
import type { Account, Message } from './accounts.ts';
import type { Told, Way } from './ways.ts';

/**
 * Derived semantic state of one agent session. Produced by folding canonical events with the
 * reducer; never persisted as the source of truth (events are), but checkpointed for fast loads.
 *
 * The state is mutated in place by the reducer for speed; consumers treat it as read-only and
 * key re-renders on `revision`.
 */
/** Generated explanation of the session. Never feeds Verified, Left or Review. */
export interface Explanation {
  basedOnSeq: number;
  model: string;
  at: string;
  what: { summary: string; currently: string | null };
  why: { summary: string; lanes: Array<{ title: string; steps: string[] }>; chain: string[] };
  how: { summary: string; root: string | null; steps: string[] };
  approachChange: {
    from: string;
    fromSteps: string[];
    why: string;
    to: string;
    toSteps: string[];
  } | null;
  canvasBlocks?: CanvasBlock[];
}

export interface RunState {
  reducerVersion: string;
  revision: number;
  latestSeq: number;

  sessionId: string;
  provider: ProviderId;
  /** Newest generated explanation, superseded by each later one. */
  explained?: Explanation;
  /** Salidium's own enrichment call, which must never be shown or explained. */
  internal?: boolean;
  /** It started in a folder no helper of Salidium uses, so it is a person's own. */
  ranElsewhere?: boolean;
  providerSessionId: string;
  cwd: string;
  repoRoot?: string;
  worktree?: { root: string; mainRoot: string; name: string; branch?: string };
  title?: string;
  model?: string;
  entrypoint?: string;
  gitBranch?: string;
  transcriptPath?: string;

  startedAt?: string;
  /** When its program was last started again. */
  begunAt?: string;
  endedAt?: string;
  lastEventAt?: string;
  status: SessionStatus;
  statusSince?: string;

  turns: Turn[];
  /** Activities by callId; `activityOrder` preserves ingestion order. */
  activities: Record<string, Activity>;
  activityOrder: string[];
  /**
   * Calls folded into the call that ran them, by child call id. Only a parent already recorded as
   * a command absorbs its children: that is a Codex code cell stored by a Salidium that predates
   * reading its processes as commands of their own.
   */
  absorbedCalls: Record<string, string>;
  /** The newest commands that write files their words do not name. */
  unreadChanges?: UnreadChange[];
  /** The agent's tool has listed the files of a command here, so one without a list changed none. */
  listsChanges?: true;
  /**
   * The steps of Git that put changes aside, brought them back or took other files, in their order,
   * from the first `git stash` on. `state/aside.ts` reads them.
   */
  gitSteps?: GitStepSeen[];
  files: Record<string, FileState>;
  /**
   * The repository Salidium found holding each changed path, by absolute path, from `file.located`.
   * Null when it looked and no repository held the path; absent when it never looked.
   */
  fileLocations: Record<string, FileLocation | null>;
  verifications: Verification[];
  plan: PlanState;
  claims: Claim[];
  /** What the agent said last, and in which turn. The end of an answer comes right behind it. */
  newest?: Message & { turn: string };
  review: ReviewItem[];
  issues: Issue[];
  subagents: Record<string, SubagentState>;
  git: GitState;
  counters: Counters;
  usage: UsageState;
  /** Ids of tool calls started but not completed (per agent lane). */
  running: string[];
  /** The newest of `waits`. */
  waiting?: WaitingState;
  /** What each agent waits for. */
  waits?: WaitingState[];
  startLogged?: boolean;
  /** Newest start of work: a session, a turn or a call. An older end is not the end. */
  lastWorkAt?: string;
  /** When each counted compaction happened. */
  compactedAt?: string[];
}

/** A message of the person, with the ways that told it. */
export interface Asked {
  text: string;
  at: string;
  seq: number;
  by: Way[];
  /** Its own turn, when it stands in that of an earlier one. See `holderOf`. */
  turnId?: string;
}

export interface Turn {
  id: string;
  index: number;
  prompt: string;
  startedAt: string;
  endedAt?: string;
  outcome?: 'completed' | 'interrupted' | 'failed';
  lastMessage?: string;
  /**
   * What was told at its ends, see `answersIn`. Absent where the last message says it all: nobody
   * told other words, and they were not cut at their limit.
   */
  accounts?: Account[];
  /** Which ways told that this is the last message. */
  endedBy?: Way[];
  /** Which ways told what the person asked. */
  askedBy?: Way[];
  /** What the person added while the agent was working on this turn, in the order of its time. */
  added?: Asked[];
  /** The person took it back: the conversation went on from before it. */
  takenBack?: true;
  /** First non-empty line of the first agent message in this turn (agent-reported). */
  headline?: string;
  /** The same of the newest message: what the agent said last when no end was recorded. */
  latest?: string;
  activityIds: string[];
  filesTouched: string[];
  verificationIds: string[];
  startSeq: number;
  endSeq?: number;
  error?: string;
  /** True when the end was inferred from the next turn starting rather than an explicit end event. */
  endInferred?: boolean;
  /** Its record told the end, and it tells one only, after all work of the turn. */
  isOver?: true;
  /** When it ended once more. */
  otherEnds?: string[];
}

export type ActivityStatus = 'running' | 'completed' | 'failed' | 'unknown';

export interface Activity {
  callId: string;
  turnId?: string;
  agentId?: string;
  toolName: string;
  kind: ToolKind;
  title: string;
  input: ToolInput;
  /** Kept while the call runs, for a permission request with the same mark. */
  inputMark?: string;
  startedAt: string;
  /** When the program began it, which its hook tells. An answer can hold calls that wait for others. */
  beganAt?: string;
  endedAt?: string;
  durationMs?: number;
  /** Set for a command too long to keep whole. Nothing may be read from what is left of its text. */
  reading?: CommandReading;
  /**
   * All of its text, from which its checks are judged. A live session has two records of a command,
   * one of a hook and one of the program, in either order. The better one takes it away.
   */
  whole?: string;
  /** The files a command changes, read before it was cut. Absent: none that its words tell. */
  writes?: CommandWrites;
  /** Set once these were taken over: the moves and removals that its record leaves open. */
  openWrites?: CommandWrite[];
  /** The files that its words name as they were before it, until the record tells its folder. */
  filesBefore?: Array<{ path: string; file?: FileState }>;
  status: ActivityStatus;
  /** Conflicting terminal records were observed for this call; no later duplicate may pick one. */
  sourceConflict?: boolean;
  result?: ToolResult;
  isError: boolean;
  errorExcerpt?: string;
  /** Preserved so a failure that arrived before its call can be interpreted once input arrives. */
  failureCause?: ToolFailureCause;
  /** As on its event: the person ran it, and not the agent. */
  byPerson?: true;
  /** As on its event: it was interrupted or refused, and the record does not show which. */
  maybeRefused?: true;
  /** As on its event: a hook kept it from beginning. */
  byHook?: true;
  /** Of the files in its list those that another session may have changed, so nobody counts them. */
  besides?: string[];
  /** What it committed and pushed stands in `git`, or some of that only in `git.unsure`. */
  gitWork?: 'read' | 'unsure';
  exit?: ExitStatus;
  seqCalled: number;
  seqCompleted?: number;
  /** Deterministic rank of the call observation currently projected into this activity. */
  callFidelity?: number;
  /** Deterministic rank of the result/failure observation currently projected here. */
  resultFidelity?: number;
  /** Whether the winning result supplied a duration instead of deriving it from timestamps. */
  resultDurationExplicit?: boolean;
  /** Event ids for drill-through to raw records. */
  eventIds: string[];
}

export interface FileState {
  path: string;
  changeCount: number;
  linesAdded: number;
  linesRemoved: number;
  kinds: FileChangeKind[];
  firstChangedAt: string;
  lastChangedAt: string;
  lastChangeSeq: number;
  lastCallId: string;
  /** Sub-agent that made the last change, if any. */
  lastAgentId?: string;
  /** Turn ids in which the file changed, in order. */
  turnIds: string[];
  /** Latest hunks (bounded) for the raw drill-through; older hunks live in the event log. */
  lastHunks?: Hunk[];
  /** The call that wrote `lastHunks`, when a later one changed the file without telling its lines. */
  linesOf?: string;
  userModifiedBefore?: boolean;
  /** Some change replaced the file without its prior content, so `linesRemoved` is a floor. */
  linesRemovedUnknown?: true;
  /** A command changed it, which no record gives lines for, so both counts are floors. */
  linesUnknown?: true;
  /** Only the words of commands say that it changed, or it changed while others worked too. */
  inferred?: true;
  /** It changed during a command of this session while another worked here, so it may be its work. */
  shared?: true;
  /** Where in the command of `lastCallId` the last change stands. */
  lastChangePlace?: number;
  /** It was not there before this session. */
  made?: true;
  /** The last change removed it. */
  gone?: true;
  /**
   * How a test file or test folder stopped running: moved out of the tests, renamed so it is no
   * longer a test, or with a test switched off in a recorded change. Absent for a deleted file
   * (`gone` tells that).
   */
  testLost?: {
    kind: 'moved' | 'renamed' | 'skipped';
    name: string;
    count?: number;
    from?: string;
    into?: string;
    folder?: true;
  };
  /** The last change is what a check printed or reported into it. */
  printed?: true;
  /** An edit tool changed it, so it is no leftover, wherever it lies in the project. */
  meant?: true;
  /** And that was its first change here, so it was there before: no temporary file of this work. */
  wasThere?: true;
  /**
   * As it was before its last change, when that is one that only the list of a command tells. It may
   * turn out to be the work of another session.
   */
  before?: FileState;
}

/** A command that writes, but whose words do not say which files. */
export interface UnreadChange {
  /** The program, as `prettier --write`. */
  what: string;
  at: string;
  seq: number;
  callId: string;
  place: number;
  /** The file its words name, when the record of that file does not show this change. */
  path?: string;
  /** It may have moved or removed that file, and a check that passes does not tell. */
  goes?: true;
  /** Nothing in its words says that it writes: a build, a script of the project. */
  guess?: true;
}

export type VerificationMethod = 'test' | 'typecheck' | 'lint' | 'build' | 'design' | 'other';
export type VerificationOutcome = 'pass' | 'fail' | 'partial' | 'unknown';

export interface VerificationCounts {
  passed?: number;
  failed?: number;
  skipped?: number;
  total?: number;
}

export interface VisualObservation {
  captureId?: string;
  target?: 'main_display' | 'frontmost_window';
  dimensions?: string;
  hasOcrOrAx?: boolean;
  ocrSummary?: string;
  ocrOrAxSummary?: string;
}

export type OtherCheck = Pick<Verification, 'method' | 'runner' | 'scope' | 'check' | 'folder'>;

export interface Verification {
  id: string;
  callId: string;
  turnId?: string;
  at: string;
  timestamp?: string;
  seq: number;
  command: string;
  runner?: string;
  method: VerificationMethod;
  outcome: VerificationOutcome;
  passed?: boolean;
  exitCode?: number;
  targets?: string[];
  summary?: string;
  visualObservation?: VisualObservation;
  counts?: VerificationCounts;
  scope: 'full' | 'partial' | 'unknown';
  exit: ExitStatus;
  /** When the run began. A run that began before an edit did not see it. */
  startedAt?: string;
  startSeq?: number;
  /** The one check inside `command` this run reports on, without wrappers and folders. */
  check?: string;
  /** Where it ran. Null: the command names a place that cannot be read. */
  folder?: string | null;
  /** Where in the command it stands. */
  place?: number;
  /** The later checks of a failed command that may be the one that failed instead of this one. */
  others?: OtherCheck[];
  /** How the outcome was established: exit code observed, summary parsed, or both. */
  outcomeEpistemic: Epistemic;
  caveats: string[];
  failureExcerpt?: string;
  // From here on no published contract names these fields: `verificationFields.test.ts` holds that.
  /** The numbers of so many printed results are added up in `counts`. */
  sum?: number;
  /** Another step of its command, which is no check, may have failed instead, or printed a failure. */
  step?: true;
  /**
   * Its results passed, and the command ended with an error. 'check': it was its own. 'command':
   * nobody knows whose.
   */
  broke?: 'check' | 'command';
  /**
   * Where its words stand in the whole command, which can be longer than `command`. `alone`: no step
   * before it changes how it runs.
   */
  piece?: { from: number; to: number; alone?: true };
  /**
   * The last lines that the command printed, of a run that did not pass. `mixed`: other steps may
   * have printed some of them. `cut`: more was printed than stands here.
   */
  printed?: { text: string; mixed?: true; cut?: true };
  /** Programs behind it in its command that may have written files, and that no table knows. */
  behind?: string[];
  /**
   * The file that was changed for this run only and put back after it, with the line. `alone`: its
   * command left every file as it was before.
   */
  trial?: { file: string; was?: string; now?: string; alone?: true };
  /**
   * While it ran the files were others, and they came back: without the changes that `git stash` had
   * put aside, or those of another branch or commit, which is `on`.
   */
  aside?: { kind: 'stash' | 'other'; on?: string };
  /** Files changed after this verification ran (so it no longer covers current state). */
  stale: boolean;
}

export interface PlanList {
  items: PlanItem[];
  at: Told;
}

export interface PlanState {
  items: PlanItem[];
  /** The last lists of steps, each with the ways that told it. The newest of them is `items`. */
  lists?: PlanList[];
  updatedAt?: string;
  updatedSeq?: number;
  explanation?: string;
}

export type ClaimKind =
  | 'status'
  | 'discovery'
  | 'approach'
  | 'verification'
  | 'remaining'
  | 'question'
  | 'summary'
  | 'other';

export interface Claim {
  /** Event this claim was extracted from; several claims may share one. */
  eventId?: string;
  id: string;
  seq: number;
  ts: string;
  turnId?: string;
  agentId?: string;
  kind: ClaimKind;
  /** Bounded, single line, with the agent's markdown flattened to the text it renders as. */
  text: string;
  /**
   * How sure the classifier is that this is a claim of that kind, 0..1. Below `CLAIM_THRESHOLD`
   * the kind is `other` and nothing may state it under a heading — see `classifyAgentMessage.ts`.
   */
  confidence: number;
  /** Which signal decided the kind. Carried so the drill-through can say why, and tests can too. */
  rule: string;
  phase: 'commentary' | 'final';
  epistemic: 'reported';
}

export type ReviewSeverity = 'info' | 'low' | 'medium' | 'high';

export interface ReviewItem {
  id: string;
  rule: string;
  severity: ReviewSeverity;
  /**
   * What kind of thing this is, with nothing instance-specific in it — "Recursive force delete",
   * "Waiting for your permission". Twenty occurrences of a rule share one label, which is what
   * lets a reader be told the kind once and the count once instead of the kind twenty times.
   */
  label: string;
  /** What distinguishes this occurrence from the others under the same label, when anything does. */
  instance?: string;
  /** `label`, plus `instance` when there is one. The one-line form, for the log and the terminal. */
  summary: string;
  detail?: string;
  refs: string[];
  createdSeq: number;
  createdAt: string;
  resolvedSeq?: number;
  epistemic: Epistemic;
}

export interface Issue {
  id: string;
  kind: 'commandFailed' | 'toolError' | 'patchFailed' | 'turnFailed' | 'interrupted';
  summary: string;
  seq: number;
  ts: string;
  callId?: string;
  resolvedSeq?: number;
}

/** What a subagent does from its start, or from when it was sent on, until its report. */
export interface Round {
  /** Empty while nobody told it. */
  start: Told;
  /** What began it came back, with the report or only with the news that it began. */
  returned?: true;
  /** `words`: how its report begins, as long as the other way can still tell of the same end. */
  end?: { at: Told; words?: string };
  /** The number of the entry that holds its report. */
  report?: number;
  /** The record told its end without the report, which it can tell later. */
  silent?: true;
  /** What waited for it was over by then, and nobody told an end of its own. */
  closedAt?: string;
}

export interface SubagentState {
  id: string;
  agentType?: string;
  description?: string;
  startedAt: string;
  endedAt?: string;
  lastMessage?: string;
  toolCalls: number;
  /** Whether it runs beside the main agent. Absent: not known. */
  background?: boolean;
  /** Its rounds, in their order. */
  rounds: Round[];
  /** The newest of its calls. */
  newestCall?: string;
  /**
   * The record this lane's row is reading from: the report it wrote back, or the record that
   * started it when it never wrote one. Every other statement on the page can be opened; this
   * one could not, which made the section that quotes a subagent verbatim the only place in the
   * app a reader had to take its word for it.
   */
  eventId: string;
}

/** A changed path's place in a Git working tree, as Salidium observed it when the change was live. */
export interface FileLocation {
  root: string;
  path: string;
  mainRoot?: string;
}

/** HEAD and branch at one session boundary, from the snapshot that boundary triggered. */
export interface RevisionAnchor {
  /**
   * The repository the snapshot read, as git reported its top level. A session can move into
   * another repository, so each anchor names its own rather than relying on `repoRoot`.
   */
  root: string;
  head?: string;
  branch?: string;
  at: string;
}

/** A step of Git that did what it says, or may have. */
export interface GitStepSeen extends GitMove {
  callId: string;
  /** The record shows that it did. */
  isSure: boolean;
  /** Files of the session that went or came back with it, as far as the record names them. */
  names?: string[];
  /** The branch before it, where the state knew it. */
  was?: string;
  /** Its command did something else as well. */
  isElse?: boolean;
}

export interface GitState {
  /** The first snapshot a session start triggered. Later starts (resumes) do not replace it. */
  atStart?: RevisionAnchor;
  /** The snapshot the latest turn end triggered. */
  atTurnEnd?: RevisionAnchor;
  head?: string;
  branch?: string;
  dirtyCount?: number;
  /** Changed paths at the start, and how many more there are now. */
  dirtyAtStart?: string[];
  newlyDirty?: number;
  /** The last known HEAD of other repositories the session worked in. */
  otherHeads?: Record<string, string>;
  snapshotAt?: string;
  /**
   * `branch`: as Git named it. It names none of a quiet commit. `folder`: where it was made, or null
   * when the command does not tell.
   */
  commits: Array<{
    sha: string;
    at: string;
    callId?: string;
    kind?: string;
    branch?: string;
    folder?: string | null;
  }>;
  /** All as they were made, in the order of their times. `commits` has none that was amended since. */
  made?: GitState['commits'];
  /** There is an amended one among them. */
  hasAmended?: true;
  /** HEAD changes observed without a corresponding commit (checkout, reset, pull). */
  headMoves: Array<{ from?: string; to: string; at: string }>;
  /** `before`: so many commits of the same command came behind it. */
  pushes: Array<{
    branch?: string;
    at: string;
    callId?: string;
    folder?: string | null;
    before?: number;
  }>;
  /** Commits and pushes in commands of which the record does not show whether they were made. */
  unsure?: Array<{
    what: 'commit' | 'push';
    at: string;
    callId: string;
    folder?: string | null;
    /** Of a commit: the first line of its message, and `kind` as in `commits`. */
    subject?: string;
    kind?: string;
    /** Of a commit: the one on which HEAD was before it, and when that was known. */
    was?: { head: string; at: string };
  }>;
  /** The commit that the last log named first. */
  looked?: { head: string; at: string };
  /** When a command last had words that can move HEAD or bring back files. */
  movedAt?: string;
  operations: Array<{ op: GitOperation; at: string; callId?: string }>;
}

export interface Counters {
  /** Some file's removed line count is unknown, so `linesRemoved` is a floor. */
  linesRemovedUnknown?: true;
  /** Some file was changed by a command, so both line counts are floors. */
  linesUnknown?: true;
  /** Commands that write files nobody can name. */
  unreadChanges?: number;
  turns: number;
  toolCalls: number;
  toolFailures: number;
  filesChanged: number;
  linesAdded: number;
  linesRemoved: number;
  commands: number;
  compactions: number;
  ingestWarnings: number;
  redactions: number;
  /** The highest number of a placeholder. A name counts as no redaction, and can hold the highest. */
  lastHidden?: number;
}

/**
 * What the agent consumed, summed from `agent.usage`. Observed tokens only: a cost in currency is
 * arithmetic over a price table, belongs wherever that table can be named, and is never state.
 *
 * Not folded into `Counters`, which is a flat bag of event tallies that only ever increments.
 * These four have to be revised downwards, because one API response's usage arrives several times
 * — see `agent.usage` — so the running per-lane total it last contributed has to sit beside them.
 */
export interface UsageState {
  /** Distinct API responses seen, not records: the denominator for a per-call figure. */
  messages: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /**
   * The newest figures each lane contributed, so a repeat replaces them instead of adding.
   * Keyed by lane rather than held as one value because subagent transcripts are separate tailed
   * sources feeding one session, so two lanes' records interleave in sequence order and a single
   * cursor would see the message id flip away and back, and stop replacing. Bounded by lane count.
   *
   * One slot per lane, rather than one per response, is enough only because a response never comes
   * back to a lane it has left: a lane is fed by one transcript file, a response id lives in one
   * file, and within a file a response's records are consecutive. Break any of those and a message id flips
   * away and back within one lane, and the second arrival adds instead of replacing.
   */
  lastByLane: Record<
    string,
    {
      messageId: string;
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      cacheWriteTokens: number;
    }
  >;
}

export interface WaitingState {
  kind: 'permission' | 'question' | 'input';
  since: string;
  summary: string;
  seq: number;
  /** The subagent that waits. Absent: the main agent. */
  agentId?: string;
  /** The call that waits for the answer. */
  callId?: string;
  /** The running calls it may be, when the request fits none of them by its words. */
  among?: string[];
  /**
   * How Salidium knows the session is waiting. A permission request, a provider notification, or a
   * question tool call is observed; a question the claim classifier read in the agent's final
   * message is only reported. Absent on checkpoints written before the distinction, which readers
   * resolve with `waitingEpistemic`.
   */
  epistemic?: 'observed' | 'reported';
}

/**
 * The provenance of a waiting state, including one checkpointed before it was recorded. Permission
 * and input waits have only ever come from provider events. An unlabelled question may have come
 * from the classifier, so it is read as the weaker claim.
 */
export function waitingEpistemic(waiting: WaitingState): 'observed' | 'reported' {
  return waiting.epistemic ?? (waiting.kind === 'question' ? 'reported' : 'observed');
}
