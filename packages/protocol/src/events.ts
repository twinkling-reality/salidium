import { z } from 'zod';
import { EpistemicSchema, EventSourceSchema, ExitStatusSchema } from './provenance.ts';
import { CanonicalTimestampSchema } from './timestamps.ts';

/**
 * Canonical event vocabulary. Every provider adapter normalizes its records into these events;
 * the core reducer folds them into semantic state. Events are append-only and idempotent: an
 * event's `id` is deterministic per provider record, so re-ingesting a transcript, receiving a
 * hook payload twice, or seeing the same tool call via both hook and transcript is harmless.
 *
 * Design rules:
 * - Payloads carry small extracted fields, not raw provider records. Large text is excerpted and
 *   flagged `truncated`; the raw record stays in the provider's file, reachable via `source.ref`.
 * - Nothing here is a judgement. Judgements (verified, needs review, remaining) are derived.
 */

// ---------------------------------------------------------------------------------------------
// Tool kinds and inputs

/** ACP-shaped superset of tool kinds; provider tool names map onto these. */
export const ToolKindSchema = z.enum([
  'command',
  'fileEdit',
  'fileWrite',
  'fileRead',
  'search',
  'webFetch',
  'webSearch',
  'subagent',
  'plan',
  'question',
  'mcp',
  'other',
]);
export type ToolKind = z.infer<typeof ToolKindSchema>;

export const CommandInputSchema = z.object({
  kind: z.literal('command'),
  command: z.string(),
  description: z.string().optional(),
  cwd: z.string().optional(),
  background: z.boolean().optional(),
});

export const FileInputSchema = z.object({
  kind: z.enum(['fileEdit', 'fileWrite', 'fileRead']),
  path: z.string(),
});

export const SearchInputSchema = z.object({
  kind: z.literal('search'),
  query: z.string(),
  path: z.string().optional(),
});

export const WebInputSchema = z.object({
  kind: z.enum(['webFetch', 'webSearch']),
  target: z.string(),
});

export const SubagentInputSchema = z.object({
  kind: z.literal('subagent'),
  description: z.string().optional(),
  agentType: z.string().optional(),
  background: z.boolean().optional(),
});

export const PlanInputSchema = z.object({ kind: z.literal('plan') });

export const QuestionInputSchema = z.object({
  kind: z.literal('question'),
  questions: z.array(z.string()),
});

export const McpInputSchema = z.object({
  kind: z.literal('mcp'),
  server: z.string(),
  tool: z.string(),
  /** Bounded path-bearing arguments captured before argsExcerpt is truncated. */
  pathArgs: z.array(z.string().max(1000)).max(32).optional(),
  /** More path arguments existed, or a longer one, than the bounded metadata could retain. */
  pathArgsTruncated: z.boolean().optional(),
  /**
   * A URI-type argument (`uri`, `url`, `href`) held a malformed percent-escape, so what it names
   * cannot be read with confidence.
   */
  pathArgsUndecodable: z.literal(true).optional(),
  argsExcerpt: z.string().optional(),
});

export const OtherInputSchema = z.object({
  kind: z.literal('other'),
  summary: z.string().optional(),
  /** Its script or one of its commands reads a sensitive file, so its output is withheld. */
  sensitive: z.literal(true).optional(),
});

export const ToolInputSchema = z.discriminatedUnion('kind', [
  CommandInputSchema,
  FileInputSchema,
  SearchInputSchema,
  WebInputSchema,
  SubagentInputSchema,
  PlanInputSchema,
  QuestionInputSchema,
  McpInputSchema,
  OtherInputSchema,
]);
export type ToolInput = z.infer<typeof ToolInputSchema>;

// ---------------------------------------------------------------------------------------------
// Tool results (evidence)

/** A unified-diff hunk, in the shape both jsdiff (Claude Code) and git produce. */
export const HunkSchema = z.object({
  oldStart: z.number().int(),
  oldLines: z.number().int(),
  newStart: z.number().int(),
  newLines: z.number().int(),
  /** Lines prefixed with ' ', '+', '-' (jsdiff structuredPatch style). */
  lines: z.array(z.string()),
});
export type Hunk = z.infer<typeof HunkSchema>;

export const FileChangeKindSchema = z.enum(['add', 'update', 'delete', 'move']);
export type FileChangeKind = z.infer<typeof FileChangeKindSchema>;

export const FileChangeSchema = z.object({
  path: z.string(),
  change: FileChangeKindSchema,
  movedFrom: z.string().optional(),
  hunks: z.array(HunkSchema).optional(),
  linesAdded: z.number().int().nonnegative(),
  linesRemoved: z.number().int().nonnegative(),
  /**
   * The provider replaced the file's content without recording what it held before, so the number
   * of removed lines is unknown. `linesRemoved` stays 0 alongside it for readers that predate this
   * field; a reader that knows the field treats the count as unknown, never as zero. Absent means
   * the count is known.
   */
  linesRemovedUnknown: z.literal(true).optional(),
  /** The provider names the file and did not count its lines. Both counts stay 0 beside it. */
  linesUnknown: z.literal(true).optional(),
  /** False when the provider reports the patch was not applied (declined/failed). */
  applied: z.boolean(),
  /** The user changed this edit in the dialog before allowing it (Claude Code `userModified`). */
  userModifiedBefore: z.boolean().optional(),
});
export type FileChange = z.infer<typeof FileChangeSchema>;

/** Structured git activity reported by the runtime alongside a command (Claude Code `gitOperation`). */
export const GitOperationSchema = z.object({
  commit: z
    .object({ sha: z.string(), kind: z.string().optional(), branch: z.string().optional() })
    .optional(),
  push: z.object({ branch: z.string().optional() }).optional(),
  branch: z.object({ ref: z.string().optional(), action: z.string().optional() }).optional(),
  pr: z
    .object({
      number: z.number().int().optional(),
      url: z.string().optional(),
      action: z.string().optional(),
    })
    .optional(),
});
export type GitOperation = z.infer<typeof GitOperationSchema>;

/**
 * The files a command changed, as the agent's own tool recorded them by comparing the repository
 * before and after. No record never means that nothing changed: the tool leaves it out in many cases.
 */
export const CommandChangesSchema = z.object({
  files: z.array(FileChangeSchema),
  /** Files that changed too and are not named. */
  more: z.number().int().positive().optional(),
  /** Another command ran in the repository at the same time, so some may be its work. */
  shared: z.literal(true).optional(),
  /** Every file of the repository that changed is in the list. Git's ignored files are not seen. */
  complete: z.literal(true).optional(),
});
export type CommandChanges = z.infer<typeof CommandChangesSchema>;

export const CommandResultSchema = z.object({
  kind: z.literal('command'),
  exit: ExitStatusSchema,
  /** Head/tail excerpt of merged output, already redacted. */
  outputExcerpt: z.string(),
  outputChars: z.number().int().nonnegative(),
  /** The excerpt is not all that was printed: the program or its recorder left something out. */
  truncated: z.boolean(),
  interrupted: z.boolean().optional(),
  timedOut: z.boolean().optional(),
  /** The command still ran when its call came back, so its end is another result or not known. */
  background: z.literal(true).optional(),
  gitOperation: GitOperationSchema.optional(),
  changed: CommandChangesSchema.optional(),
});

export const FileChangesResultSchema = z.object({
  kind: z.literal('fileChanges'),
  changes: z.array(FileChangeSchema),
});

export const FileReadResultSchema = z.object({
  kind: z.literal('fileRead'),
  path: z.string(),
  /** Suppressed when the path is a known sensitive file (.env, keys, credentials). */
  suppressed: z.boolean().optional(),
});

export const SubagentResultSchema = z.object({
  kind: z.literal('subagent'),
  agentId: z.string().optional(),
  status: z.enum(['completed', 'launched', 'failed', 'unknown']),
  summaryExcerpt: z.string().optional(),
  toolCalls: z.number().int().optional(),
  durationMs: z.number().int().optional(),
});

export const GenericResultSchema = z.object({
  kind: z.literal('generic'),
  excerpt: z.string().optional(),
});

export const ToolResultSchema = z.discriminatedUnion('kind', [
  CommandResultSchema,
  FileChangesResultSchema,
  FileReadResultSchema,
  SubagentResultSchema,
  GenericResultSchema,
]);
export type ToolResult = z.infer<typeof ToolResultSchema>;

// ---------------------------------------------------------------------------------------------
// Plans / tasks

export const PlanItemStatusSchema = z.enum(['pending', 'in_progress', 'completed', 'cancelled']);
export type PlanItemStatus = z.infer<typeof PlanItemStatusSchema>;

export const PlanItemSchema = z.object({
  id: z.string(),
  text: z.string(),
  status: PlanItemStatusSchema,
  activeForm: z.string().optional(),
  /** False when the provider changed a step without saying its status: the known one stays. */
  statusKnown: z.literal(false).optional(),
});
export type PlanItem = z.infer<typeof PlanItemSchema>;

// ---------------------------------------------------------------------------------------------
// Event envelope and payloads

const Base = z.object({
  /** Deterministic, unique within the session. */
  id: z.string(),
  sessionId: z.string(),
  ts: CanonicalTimestampSchema,
  tsSource: z.enum(['provider', 'ingest']),
  /** Sub-agent lane; absent for the main agent. */
  agentId: z.string().optional(),
  /** Provider turn identifier (Claude Code prompt_id, Codex turn_id) when known. */
  turnId: z.string().optional(),
  source: EventSourceSchema,
  /**
   * What the adapter left out of these words because only it knows that it can be a secret. The
   * redaction learns from it what is to be hidden in the rest of the session, and takes it out: it
   * is never stored.
   */
  secrets: z.array(z.string()).optional(),
  /**
   * A text that must not be shown, where only the adapter still has it: what the agent read of a
   * sensitive file or wrote into it, or what a command printed. The redaction learns from it which
   * values are to be hidden later, and takes it out. It is never stored.
   */
  withheld: z.string().optional(),
  /**
   * Where the program stood when it wrote this record. Only from there a name such as `config` can
   * say that it is one of a sensitive file. It is not stored.
   */
  folder: z.string().optional(),
  /** Number of credential-shaped spans redacted from this event at ingest (stamped by the daemon). */
  redactions: z.number().int().nonnegative().optional(),
});

export const SessionStartedEventSchema = Base.extend({
  kind: z.literal('session.started'),
  cwd: z.string(),
  model: z.string().optional(),
  entrypoint: z.string().optional(),
  gitBranch: z.string().optional(),
  /** startup | resume | clear | compact | fork (provider vocabulary, passed through). */
  reason: z.string().optional(),
  title: z.string().optional(),
  transcriptPath: z.string().optional(),
});

/** Partial metadata update learned after the session started (model seen, title set, branch changed). */
export const SessionUpdatedEventSchema = Base.extend({
  kind: z.literal('session.updated'),
  model: z.string().optional(),
  title: z.string().optional(),
  gitBranch: z.string().optional(),
  cwd: z.string().optional(),
  /** Turns that the person took back: the conversation goes on from before the first of them. */
  takesBack: z.array(z.string()).optional(),
  /** Turns that were taken back, and that went on after it. */
  wentOn: z.array(z.string()).optional(),
});

export const SessionEndedEventSchema = Base.extend({
  kind: z.literal('session.ended'),
  reason: z.string().optional(),
});

export const TurnStartedEventSchema = Base.extend({
  kind: z.literal('turn.started'),
  prompt: z.string(),
  promptTruncated: z.boolean().optional(),
});

export const TurnEndedEventSchema = Base.extend({
  kind: z.literal('turn.ended'),
  lastMessage: z.string().optional(),
  /**
   * The events of the messages that make up `lastMessage`, where it was cut at its limit and went on
   * in another one. Only a record tells that: a hook knows the last message alone.
   */
  parts: z.array(z.string()).optional(),
  outcome: z.enum(['completed', 'interrupted', 'failed']),
  error: z.string().optional(),
});

export const AgentMessageEventSchema = Base.extend({
  kind: z.literal('agent.message'),
  text: z.string(),
  truncated: z.boolean().optional(),
  /** Codex distinguishes commentary from the final answer; Claude Code text blocks are 'commentary'
   *  until the turn ends, when the last message is also delivered via turn.ended. */
  phase: z.enum(['commentary', 'final']).optional(),
  messageId: z.string().optional(),
});

export const AgentThinkingEventSchema = Base.extend({
  kind: z.literal('agent.thinking'),
  /** Length only. Thinking text is internal reasoning; Salidium neither stores nor shows it. */
  chars: z.number().int().nonnegative(),
});

/**
 * What one API response consumed. Tokens are observed and may be printed as fact; money is not.
 * A currency figure is Salidium's own arithmetic over a price table, and on a subscription no
 * dollar is charged, so no rate and no total belongs on this event.
 *
 * `messageId` is the unit of accounting, and the reason this is an event rather than a field on
 * the envelope. Claude Code writes one transcript record per content block and stamps the whole
 * response's usage onto every one of them. A consumer must therefore replace the running total for
 * a message id rather than add to it; within a response the figures grow and the last record is the
 * complete snapshot.
 *
 * The envelope is wrong for a second, independent reason: some assistant records produce no other
 * canonical event while others produce more than one, so usage riding on another event would be
 * lost or duplicated.
 */
export const AgentUsageEventSchema = Base.extend({
  kind: z.literal('agent.usage'),
  /** The provider's id for the API response this usage describes. Repeats across its records. */
  messageId: z.string(),
  model: z.string().max(120).optional(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative(),
  cacheWriteTokens: z.number().int().nonnegative(),
});

export const ToolCalledEventSchema = Base.extend({
  kind: z.literal('tool.called'),
  callId: z.string(),
  toolName: z.string(),
  input: ToolInputSchema,
  /** Human-readable one-liner derived deterministically from input (e.g. "Edit src/auth.ts"). */
  title: z.string(),
  /** Is also on the permission request for the same input, which does not name its call. */
  inputMark: z.string().optional(),
  /**
   * The call this one ran inside, when the provider records both: a process a Codex code-mode
   * cell started names the cell. A reader that holds the parent as the activity for this work
   * folds the child into it rather than showing the work twice.
   */
  parentCallId: z.string().optional(),
  /** The person ran it in the program of the agent, and not the agent. */
  byPerson: z.literal(true).optional(),
  /**
   * Where earlier checks show a value that is known since then: its place in the command of that
   * call, and its placeholder. With another name one check would be two.
   */
  hiddenNow: z
    .array(z.object({ callId: z.string(), from: z.number(), to: z.number(), as: z.string() }))
    .optional(),
});

export const ToolCompletedEventSchema = Base.extend({
  kind: z.literal('tool.completed'),
  callId: z.string(),
  toolName: z.string(),
  result: ToolResultSchema,
  isError: z.boolean(),
  durationMs: z.number().int().nonnegative().optional(),
});

export const ToolFailureCauseSchema = z.enum([
  'error',
  'rejected',
  'denied',
  'interrupted',
  'timeout',
]);
export type ToolFailureCause = z.infer<typeof ToolFailureCauseSchema>;

export const ToolFailedEventSchema = Base.extend({
  kind: z.literal('tool.failed'),
  callId: z.string(),
  toolName: z.string(),
  errorExcerpt: z.string(),
  /** Not all of it is here: the program or its recorder left something out. */
  truncated: z.literal(true).optional(),
  /** error = the tool itself failed; rejected/denied = a human or policy stopped it (not an agent failure). */
  cause: ToolFailureCauseSchema,
  /**
   * With 'interrupted': the record tells a call that was stopped and one that never began because it
   * was refused in the same words, so this one may be either.
   */
  maybeRefused: z.literal(true).optional(),
  /** With 'denied': a hook kept it from beginning. */
  byHook: z.literal(true).optional(),
  exit: ExitStatusSchema.optional(),
  interrupted: z.boolean().optional(),
  durationMs: z.number().int().nonnegative().optional(),
});

export const SubagentStartedEventSchema = Base.extend({
  kind: z.literal('subagent.started'),
  subagentId: z.string(),
  agentType: z.string().optional(),
  description: z.string().optional(),
  transcriptPath: z.string().optional(),
  parentCallId: z.string().optional(),
});

export const SubagentEndedEventSchema = Base.extend({
  kind: z.literal('subagent.ended'),
  subagentId: z.string(),
  lastMessage: z.string().optional(),
});

export const PlanUpdatedEventSchema = Base.extend({
  kind: z.literal('plan.updated'),
  /** replace: the list is the full plan (TodoWrite, Codex update_plan). merge: upsert by id (TaskCreate/TaskUpdate). */
  mode: z.enum(['replace', 'merge']),
  items: z.array(PlanItemSchema),
  /** Agent-provided rationale for the plan change (Codex `explanation`). */
  explanation: z.string().optional(),
});

export const CompactionEventSchema = Base.extend({
  kind: z.literal('compaction'),
  trigger: z.string().optional(),
  summaryExcerpt: z.string().optional(),
});

export const PermissionRequestedEventSchema = Base.extend({
  kind: z.literal('permission.requested'),
  toolName: z.string(),
  summary: z.string(),
  /** The mark of the call that waits for the answer. */
  inputMark: z.string().optional(),
  /** The whole command, to decide what of the summary may be kept. Never stored. */
  command: z.string().optional(),
});

export const NotificationEventSchema = Base.extend({
  kind: z.literal('notification'),
  notificationType: z.string().optional(),
  message: z.string(),
});

/** Salidium's own read-only observation of the repository (enricher output). */
export const GitSnapshotEventSchema = Base.extend({
  kind: z.literal('git.snapshot'),
  /**
   * What prompted the observation. Absent on snapshots recorded before it was written, which is
   * why nothing may treat an absent trigger as any particular boundary.
   */
  trigger: z.enum(['session.started', 'turn.ended', 'commit']).optional(),
  repoRoot: z.string(),
  head: z.string().optional(),
  branch: z.string().optional(),
  /**
   * Porcelain v2 status codes for dirty paths (bounded list). Absent from snapshots taken after
   * Salidium stopped running `git status`, which can run a repository's own commands: absent
   * means not read, never clean.
   */
  dirty: z.array(z.object({ path: z.string(), status: z.string() })).optional(),
  dirtyTruncated: z.boolean().optional(),
});

/**
 * Where Salidium found changed files on disk, by its own read-only look at the filesystem when the
 * change was live: the Git working tree that holds each path and the path relative to it. Never
 * written for history imports, because the filesystem now says nothing about the filesystem then.
 * `repository` is null when no repository holds the path or Salidium could not tell; nothing is
 * guessed. An entry supersedes the session's earlier entry for the same path.
 */
export const FileLocatedEventSchema = Base.extend({
  kind: z.literal('file.located'),
  files: z
    .array(
      z.object({
        path: z.string(),
        repository: z
          .object({
            /** Top level of the working tree that holds the path. */
            root: z.string(),
            /** The path relative to `root`, with `/` separators. */
            path: z.string(),
            /** For a linked worktree, the repository it belongs to; absent for a main tree. */
            mainRoot: z.string().optional(),
          })
          .nullable(),
      }),
    )
    .max(64),
  /**
   * Files that a command of this session is recorded to have changed while another session worked
   * in the same folder and changed them too, so whose work they are is not known.
   */
  shared: z.object({ callId: z.string(), paths: z.array(z.string()).max(64) }).optional(),
});

/** Ingest problems are events too, so the UI can say "3 records could not be parsed" honestly. */
export const IngestWarningEventSchema = Base.extend({
  kind: z.literal('ingest.warning'),
  code: z.enum(['malformed-record', 'unsupported-record', 'truncated-record', 'source-gap']),
  detail: z.string().optional(),
});

/**
 * A model-written explanation of the session, produced by asking the user's own agent to read the
 * evidence Salidium already holds. This is the only content in the system with `explained`
 * provenance: it is generated, not observed, so it may never contribute to Verified, Left or
 * Review, and the UI must mark it as generated wherever it appears.
 *
 * It is an event so it stays in the append-only log: replayable, scrubbable, and superseded by
 * the next one rather than mutated in place.
 *
 * Every `max()` on a step list is a layout budget, not a taste. `FlowDiagram` gives each step one
 * column of the page, so at --page-w 1000px and --space-6 gaps a node is 181px wide at five and
 * 147px at six; app.css already records that a five-node run in a ~650px column was five columns
 * of one word each, which is what the 860px container breakpoint exists to catch.
 *
 * The model is asked for five steps. The schema leaves one item of tolerance because prompts guide
 * output better than `maxItems`, while rejecting a small overshoot would cost a full retry.
 *
 * `approachChange` allows four steps because `BeforeAfter` can lay out two runs of four without
 * losing legibility. Every `min()` stays: an empty `chain` or `steps` makes the UI omit that whole
 * section, so `.min(1)` turns a silent disappearance into a retry.
 * `.min(2)` on the two approach paths is what makes them paths rather than a pair of boxes.
 */
const DiagramStepSchema = z
  .string()
  .max(200)
  .refine(
    (value) => value.trim().split(/\s+/).filter(Boolean).length <= 6,
    'diagram steps contain at most six words',
  );

/**
 * Constrained interactive visual primitives for the Declarative Interface Language
 * (`salidium.canvas-spec/v1`). Each block binds by reference (`refs`) to observed session
 * records (`file:<path>`, `call:<callId>`, `subagent:<id>`, `turn:<index>`, `edge:<id>`)
 * rather than duplicating or hallucinating telemetry values.
 */
export const CanvasBlockKindSchema = z.enum([
  'failure-chain',
  'topology',
  'blast-radius',
  'subagent-fanout',
  'turn-pipeline',
  'decisions',
]);
export type CanvasBlockKind = z.infer<typeof CanvasBlockKindSchema>;

export const CanvasBlockSchema = z.object({
  kind: CanvasBlockKindSchema,
  priority: z.enum(['primary', 'secondary']).default('primary'),
  reason: z.string().max(240),
  refs: z.array(z.string().max(300)).max(24).default([]),
  density: z.enum(['files', 'modules']).optional(),
});
export type CanvasBlock = z.infer<typeof CanvasBlockSchema>;

/**
 * Communicative moves of the engineering supervision brief (Mann & Thompson RST):
 * - `action-scope`: Nucleus: what changed (or was investigated) and why.
 * - `mechanism-blast`: Satellite (Elaboration / Result): internal coupling and untouched callers.
 * - `epistemic-verification`: Satellite (Evidence / Concession): observed checks vs. unverified surface.
 * - `next-focus`: Satellite (Enablement): immediate human supervision priority.
 */
export const CanvasBriefMoveKindSchema = z.enum([
  'action-scope',
  'mechanism-blast',
  'epistemic-verification',
  'next-focus',
]);
export type CanvasBriefMoveKind = z.infer<typeof CanvasBriefMoveKindSchema>;

export const CanvasBriefRhetoricalRelationSchema = z.enum([
  'nucleus',
  'elaboration',
  'causal-result',
  'evidence',
  'concession',
  'enablement',
]);
export type CanvasBriefRhetoricalRelation = z.infer<typeof CanvasBriefRhetoricalRelationSchema>;

export const CanvasBriefTokenKindSchema = z.enum([
  'file',
  'file-rollup',
  'caller',
  'caller-rollup',
  'check',
  'command',
  'subagent',
  'commit',
  'review',
  'plan',
  'turn',
  'metric',
]);
export type CanvasBriefTokenKind = z.infer<typeof CanvasBriefTokenKindSchema>;

export const CanvasBriefTextSegmentSchema = z.object({
  kind: z.literal('text'),
  text: z.string().max(360),
});
export type CanvasBriefTextSegment = z.infer<typeof CanvasBriefTextSegmentSchema>;

export const EpistemicDriftKindSchema = z.enum([
  'invalidated',
  'regressed',
  'blast-expanded',
  'newly-touched',
  'newly-proven',
  'unchanged',
]);
export type EpistemicDriftKind = z.infer<typeof EpistemicDriftKindSchema>;

export const CanvasBriefTokenSegmentSchema = z.object({
  kind: z.literal('token'),
  tokenKind: CanvasBriefTokenKindSchema,
  /** Concise human-scannable surface text, e.g. "SessionCanvas.tsx" or "+3 more files". */
  label: z.string().max(160),
  /** Optional secondary badge text inside the token, e.g. "+84 -12" or "1/7 failed". */
  detail: z.string().max(80).optional(),
  /** Epistemic provenance of this specific token. */
  epistemic: EpistemicSchema,
  /** Visual tone for semantic styling in the brief. */
  tone: z.enum(['neutral', 'good', 'warn', 'bad', 'accent']).default('neutral'),
  /**
   * Verified ground-truth references (`file:<path>`, `call:<callId>`, `edge:<id>`,
   * `subagent:<id>`, `turn:<index>`). Guaranteed non-empty and validated against
   * `collectValidCanvasRefs`.
   */
  refs: z.array(z.string().max(300)).min(1).max(16),
  /** Direct `callId` or `eventId` suitable for passing to `onRef(actionRef)` on click. */
  actionRef: z.string().max(300).optional(),
  /** Canonical or relative file path for bidirectional topology hover brushing. */
  focusPath: z.string().max(300).optional(),
  /** Multiple canonical or relative file paths for rollup token hover brushing. */
  focusPaths: z.array(z.string().max(300)).max(16).optional(),
  /** Epistemic drift status when evaluating a cross-turn or since-seen delta. */
  deltaStatus: EpistemicDriftKindSchema.optional(),
  /** Line additions for Tufte word-sized diff spark-bar rendering. */
  additions: z.number().int().nonnegative().optional(),
  /** Line deletions for Tufte word-sized diff spark-bar rendering. */
  deletions: z.number().int().nonnegative().optional(),
  /** Recent check run outcomes for Tufte word-sized check tick strips. */
  checkOutcomes: z
    .array(z.enum(['pass', 'fail', 'partial', 'unknown']))
    .max(12)
    .optional(),
});
export type CanvasBriefTokenSegment = z.infer<typeof CanvasBriefTokenSegmentSchema>;

export const CanvasBriefSegmentSchema = z.discriminatedUnion('kind', [
  CanvasBriefTextSegmentSchema,
  CanvasBriefTokenSegmentSchema,
]);
export type CanvasBriefSegment = z.infer<typeof CanvasBriefSegmentSchema>;

export const CanvasBriefMoveSchema = z.object({
  kind: CanvasBriefMoveKindSchema,
  relation: CanvasBriefRhetoricalRelationSchema,
  /** Dominant epistemic class of the move's assertion. */
  epistemic: EpistemicSchema,
  /** Structured inline segments (text + interactive provenance tokens). */
  segments: z.array(CanvasBriefSegmentSchema).min(1).max(24),
  /** Pre-rendered plain text of `segments` for CLI, screen readers, and copy-to-clipboard. */
  plainText: z.string().max(600),
  /** Union of all verified refs cited within this move. */
  refs: z.array(z.string().max(300)).max(24),
});
export type CanvasBriefMove = z.infer<typeof CanvasBriefMoveSchema>;

export const SessionArchetypeSchema = z.enum([
  'verified-edit',
  'failing-or-unverified-edit',
  'blast-radius-edit',
  'read-only-exploration',
  'active-mid-flight',
]);
export type SessionArchetype = z.infer<typeof SessionArchetypeSchema>;

export const SessionStatusSchema = z.enum(['working', 'idle', 'waiting', 'ended', 'unknown']);
export type SessionStatus = z.infer<typeof SessionStatusSchema>;

export const CrossLaneOverlapSchema = z.object({
  sessionId: z.string(),
  sessionTitle: z.string().optional(),
  status: SessionStatusSchema.optional(),
  sameWorktree: z.boolean().optional(),
  worktreeRoot: z.string().optional(),
  worktreeName: z.string().optional(),
  branch: z.string().optional(),
  sharedFiles: z.array(z.string()),
  sharedDependents: z.array(z.string()),
});
export interface CrossLaneOverlap {
  sessionId: string;
  sessionTitle?: string;
  status?: SessionStatus;
  sameWorktree?: boolean;
  worktreeRoot?: string;
  worktreeName?: string;
  branch?: string;
  sharedFiles: string[];
  sharedDependents: string[];
}

export const ClaimGroundingStatusSchema = z.enum([
  'corroborated',
  'static-checked',
  'implemented-unverified',
  'announced-only',
  'contradicted',
  'superseded',
  'unverifiable',
]);
export type ClaimGroundingStatus = z.infer<typeof ClaimGroundingStatusSchema>;

export const GroundedPlanItemSchema = z.object({
  id: z.string(),
  text: z.string(),
  status: PlanItemStatusSchema,
  activeForm: z.string().optional(),
  grounding: ClaimGroundingStatusSchema,
  epistemic: EpistemicSchema,
  citedFiles: z.array(z.string()),
  matchedFiles: z.array(z.string()),
  reason: z.string().optional(),
  refs: z.array(z.string()),
});
export type GroundedPlanItem = z.infer<typeof GroundedPlanItemSchema>;

export const GroundedClaimKindSchema = z.enum([
  'status',
  'discovery',
  'approach',
  'verification',
  'remaining',
  'question',
  'summary',
  'other',
]);
export type GroundedClaimKind = z.infer<typeof GroundedClaimKindSchema>;

export const GroundedClaimItemSchema = z.object({
  id: z.string(),
  seq: z.number().int().nonnegative(),
  ts: CanonicalTimestampSchema,
  turnId: z.string().optional(),
  agentId: z.string().optional(),
  kind: GroundedClaimKindSchema,
  text: z.string(),
  grounding: ClaimGroundingStatusSchema,
  epistemic: EpistemicSchema,
  citedFiles: z.array(z.string()),
  matchedFiles: z.array(z.string()),
  supersededBySeq: z.number().int().nonnegative().optional(),
  reason: z.string().optional(),
  refs: z.array(z.string()),
});
export type GroundedClaimItem = z.infer<typeof GroundedClaimItemSchema>;

export const SessionGroundingCountsSchema = z.object({
  corroborated: z.number().int().nonnegative(),
  staticChecked: z.number().int().nonnegative(),
  implementedUnverified: z.number().int().nonnegative(),
  announcedOnly: z.number().int().nonnegative(),
  contradicted: z.number().int().nonnegative(),
  superseded: z.number().int().nonnegative(),
});
export type SessionGroundingCounts = z.infer<typeof SessionGroundingCountsSchema>;

export const SessionGroundingSummarySchema = z.object({
  planItems: z.array(GroundedPlanItemSchema),
  claims: z.array(GroundedClaimItemSchema),
  stalePlan: z.boolean(),
  counts: SessionGroundingCountsSchema,
});
export type SessionGroundingSummary = z.infer<typeof SessionGroundingSummarySchema>;

export const SessionFreshnessStateSchema = z.enum([
  'current',
  'concurrent-collision',
  'superseded-by-session',
  'head-drifted',
  'uncommitted',
]);
export type SessionFreshnessState = z.infer<typeof SessionFreshnessStateSchema>;

export const SupersedingSessionRefSchema = z.object({
  sessionId: z.string(),
  sessionTitle: z.string().optional(),
  status: z.string().optional(),
  sharedFiles: z.array(z.string()),
  verifiedAfter: z.boolean().optional(),
  latestChangeAt: z.string().optional(),
});
export type SupersedingSessionRef = z.infer<typeof SupersedingSessionRefSchema>;

export const ConcurrentCollisionRefSchema = z.object({
  sessionId: z.string(),
  sessionTitle: z.string().optional(),
  status: z.string().optional(),
  sameWorktree: z.boolean(),
  worktreeRoot: z.string().optional(),
  worktreeName: z.string().optional(),
  branch: z.string().optional(),
  sharedFiles: z.array(z.string()),
  sharedDependents: z.array(z.string()),
});
export type ConcurrentCollisionRef = z.infer<typeof ConcurrentCollisionRefSchema>;

export const SessionFreshnessSchema = z.object({
  state: SessionFreshnessStateSchema,
  epistemic: z.enum(['observed', 'inferred']),
  summary: z.string(),
  anchoredHead: z.string().optional(),
  currentHead: z.string().optional(),
  supersedingSessions: z.array(SupersedingSessionRefSchema).optional(),
  concurrentCollisions: z.array(ConcurrentCollisionRefSchema).optional(),
});
export type SessionFreshness = z.infer<typeof SessionFreshnessSchema>;

export const VerificationMethodSchema = z.enum([
  'test',
  'typecheck',
  'lint',
  'build',
  'design',
  'other',
]);
export type VerificationMethod = z.infer<typeof VerificationMethodSchema>;

export const CanvasVerificationMethodEntrySchema = z.object({
  method: VerificationMethodSchema,
  status: z.enum(['verified', 'passed', 'failed', 'stale', 'unverified', 'none']),
  outcome: z.enum(['pass', 'fail', 'partial', 'unknown']).optional(),
  label: z.string().optional(),
  command: z.string().optional(),
  stale: z.boolean().optional(),
  lastRunAt: z.string().optional(),
});
export type CanvasVerificationMethodEntry = z.infer<typeof CanvasVerificationMethodEntrySchema>;

export const CanvasVerificationMoveSchema = z.object({
  methods: z.array(CanvasVerificationMethodEntrySchema),
  invalidatedCount: z.number().int().nonnegative(),
  unverifiedCount: z.number().int().nonnegative().optional(),
  verifiedCount: z.number().int().nonnegative().optional(),
  failedCount: z.number().int().nonnegative().optional(),
});
export type CanvasVerificationMove = z.infer<typeof CanvasVerificationMoveSchema>;

export const CanvasFootprintFileSchema = z.object({
  path: z.string(),
  status: z.enum(['verified', 'unverified', 'failed']),
  linesAdded: z.number().int().nonnegative().optional(),
  linesRemoved: z.number().int().nonnegative().optional(),
  module: z.string().optional(),
  drift: EpistemicDriftKindSchema.optional(),
});
export type CanvasFootprintFile = z.infer<typeof CanvasFootprintFileSchema>;

export const CanvasFootprintModuleSchema = z.object({
  id: z.string(),
  name: z.string().optional(),
  files: z.array(z.string()),
});
export type CanvasFootprintModule = z.infer<typeof CanvasFootprintModuleSchema>;

export const CanvasFootprintMoveSchema = z.object({
  editedFiles: z.array(CanvasFootprintFileSchema),
  modules: z.array(CanvasFootprintModuleSchema).optional(),
  blastRadius: z.object({
    unverifiedDependents: z.number().int().nonnegative(),
    untouchedCallers: z.array(z.string()).optional(),
  }),
});
export type CanvasFootprintMove = z.infer<typeof CanvasFootprintMoveSchema>;

export const CanvasBriefClaimSchema = z.object({
  id: z.string(),
  text: z.string(),
  citedFiles: z.array(z.string()).optional(),
  refs: z.array(z.string()).optional(),
  grounding: ClaimGroundingStatusSchema.optional(),
  supersededBySeq: z.number().int().nonnegative().optional(),
});
export type CanvasBriefClaim = z.infer<typeof CanvasBriefClaimSchema>;

export const CanvasBriefSpecSchema = z.object({
  archetype: SessionArchetypeSchema,
  /** Whether any move incorporates `explained` model prose alongside deterministic telemetry. */
  mode: z.enum(['deterministic', 'hybrid-explained']),
  moves: z.array(CanvasBriefMoveSchema).min(2).max(4),
  crossLaneOverlaps: z.array(CrossLaneOverlapSchema).optional(),
  grounding: SessionGroundingSummarySchema.optional(),
  freshness: SessionFreshnessSchema.optional(),
  move1Intent: z
    .object({
      claims: z.array(CanvasBriefClaimSchema).optional(),
    })
    .optional(),
  move2Footprint: CanvasFootprintMoveSchema.optional(),
  move3Verification: CanvasVerificationMoveSchema.optional(),
  claims: z.array(CanvasBriefClaimSchema).optional(),
});
export type CanvasBriefSpec = z.infer<typeof CanvasBriefSpecSchema>;

export const CanvasSpecSchema = z.object({
  format: z.literal('salidium.canvas-spec/v1'),
  composer: z.enum(['deterministic', 'model']),
  model: z.string().max(120).optional(),
  headline: z.string().max(240),
  recommendedDensity: z.enum(['files', 'modules']),
  blocks: z.array(CanvasBlockSchema).min(1).max(6),
  /** Structured 2-to-4 move engineering supervision brief with verified inline provenance tokens. */
  brief: CanvasBriefSpecSchema.optional(),
});
export type CanvasSpec = z.infer<typeof CanvasSpecSchema>;

export const ExplanationEventSchema = Base.extend({
  kind: z.literal('salidium.explanation'),
  /** Sequence of the newest event the explanation was written from. */
  basedOnSeq: z.number().int().nonnegative(),
  model: z.string().max(120),
  what: z.object({
    summary: z.string().max(600),
    currently: z.string().max(600).nullable(),
  }),
  /**
   * `lanes` carry shape, not just sequence: concurrent actors whose paths converge into `chain`.
   * Empty lanes mean the cause is linear and `chain` is the whole of it. This is what lets a race
   * condition be drawn as a race rather than described as a list.
   */
  why: z.object({
    summary: z.string().max(600),
    lanes: z
      .array(
        z.object({
          title: z.string().max(100),
          steps: z.array(DiagramStepSchema).min(1).max(4),
        }),
      )
      .max(3)
      .refine((lanes) => lanes.length === 0 || lanes.length >= 2, 'lanes are empty or converging')
      .default([]),
    chain: z.array(DiagramStepSchema).min(1).max(6),
  }),
  how: z.object({
    summary: z.string().max(600),
    /** The component the change centres on; steps hang beneath it. */
    root: z.string().max(200).nullable().default(null),
    steps: z.array(DiagramStepSchema).min(1).max(6),
  }),
  approachChange: z
    .object({
      from: z.string().max(200),
      fromSteps: z.array(DiagramStepSchema).min(2).max(4),
      why: z.string().max(600),
      to: z.string().max(200),
      toSteps: z.array(DiagramStepSchema).min(2).max(4),
    })
    .nullable(),
  /** Optional model-suggested visual block composition (`salidium.canvas-spec/v1`). */
  canvasBlocks: z.array(CanvasBlockSchema).max(6).optional(),
});

export const CanonicalEventSchema = z.discriminatedUnion('kind', [
  SessionStartedEventSchema,
  SessionUpdatedEventSchema,
  SessionEndedEventSchema,
  TurnStartedEventSchema,
  TurnEndedEventSchema,
  AgentMessageEventSchema,
  AgentThinkingEventSchema,
  AgentUsageEventSchema,
  ToolCalledEventSchema,
  ToolCompletedEventSchema,
  ToolFailedEventSchema,
  SubagentStartedEventSchema,
  SubagentEndedEventSchema,
  PlanUpdatedEventSchema,
  CompactionEventSchema,
  PermissionRequestedEventSchema,
  NotificationEventSchema,
  GitSnapshotEventSchema,
  FileLocatedEventSchema,
  IngestWarningEventSchema,
  ExplanationEventSchema,
]);
export type CanonicalEvent = z.infer<typeof CanonicalEventSchema>;
export type CanonicalEventKind = CanonicalEvent['kind'];
export type CanonicalEventOf<K extends CanonicalEventKind> = Extract<CanonicalEvent, { kind: K }>;

/** An event once accepted by the store: it has a monotonic sequence number within its session. */
export const StoredEventSchema = z.object({ seq: z.number().int().nonnegative() });
type WithSeq<E> = E & { seq: number };
/** Distributed over the union so `Extract<StoredEvent, { kind: K }>` keeps working. */
export type StoredEvent = {
  [K in CanonicalEventKind]: WithSeq<CanonicalEventOf<K>>;
}[CanonicalEventKind];
export type StoredEventOf<K extends CanonicalEventKind> = Extract<StoredEvent, { kind: K }>;
