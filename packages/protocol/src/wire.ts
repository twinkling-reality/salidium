import { z } from 'zod';
import { SemanticChangeSchema } from './changes.ts';
import {
  CanonicalEventSchema,
  type CanvasBriefSpec,
  CanvasBriefSpecSchema,
  type CanvasVerificationMove,
  CanvasVerificationMoveSchema,
  type ClaimGroundingStatus,
  ClaimGroundingStatusSchema,
  type ConcurrentCollisionRef,
  ConcurrentCollisionRefSchema,
  type CrossLaneOverlap,
  CrossLaneOverlapSchema,
  ExplanationEventSchema,
  type GroundedClaimItem,
  GroundedClaimItemSchema,
  type GroundedClaimKind,
  GroundedClaimKindSchema,
  type GroundedPlanItem,
  GroundedPlanItemSchema,
  type SessionFreshness,
  SessionFreshnessSchema,
  type SessionFreshnessState,
  SessionFreshnessStateSchema,
  type SessionGroundingCounts,
  SessionGroundingCountsSchema,
  type SessionGroundingSummary,
  SessionGroundingSummarySchema,
  type SessionStatus,
  SessionStatusSchema,
  StoredEventSchema,
  type SupersedingSessionRef,
  SupersedingSessionRefSchema,
  type VerificationMethod,
  VerificationMethodSchema,
} from './events.ts';
import type { NoruTriadStatus, TriadStatus } from './operations.ts';
import type { SessionRow } from './page.ts';
import { EpistemicSchema, ProviderIdSchema } from './provenance.ts';
import { CanonicalTimestampSchema } from './timestamps.ts';

export {
  type CanvasBriefSpec,
  CanvasBriefSpecSchema,
  type CanvasVerificationMove,
  CanvasVerificationMoveSchema,
  type ClaimGroundingStatus,
  ClaimGroundingStatusSchema,
  type ConcurrentCollisionRef,
  ConcurrentCollisionRefSchema,
  type CrossLaneOverlap,
  CrossLaneOverlapSchema,
  type GroundedClaimItem,
  GroundedClaimItemSchema,
  type GroundedClaimKind,
  GroundedClaimKindSchema,
  type GroundedPlanItem,
  GroundedPlanItemSchema,
  type NoruTriadStatus,
  type SessionFreshness,
  SessionFreshnessSchema,
  type SessionFreshnessState,
  SessionFreshnessStateSchema,
  type SessionGroundingCounts,
  SessionGroundingCountsSchema,
  type SessionGroundingSummary,
  SessionGroundingSummarySchema,
  type SessionStatus,
  SessionStatusSchema,
  type SupersedingSessionRef,
  SupersedingSessionRefSchema,
  type TriadStatus,
  type VerificationMethod,
  VerificationMethodSchema,
};

export const WorktreeLaneInfoSchema = z.object({
  root: z.string(),
  mainRoot: z.string(),
  name: z.string(),
  branch: z.string().optional(),
});
export interface WorktreeLaneInfo {
  root: string;
  mainRoot: string;
  name: string;
  branch?: string;
}

export const MethodStatusSchema = z.object({
  status: z.enum([
    'pass',
    'fail',
    'partial',
    'unknown',
    'verified',
    'passed',
    'failed',
    'stale',
    'unverified',
    'none',
  ]),
  outcome: z.enum(['pass', 'fail', 'partial', 'unknown']).optional(),
  passed: z.boolean().optional(),
  stale: z.boolean().optional(),
  lastSeq: z.number().int().nonnegative().optional(),
  lastRunAt: z.string().optional(),
  command: z.string().optional(),
  summary: z.string().optional(),
  runs: z.number().int().nonnegative().optional(),
});
export interface MethodStatus {
  status:
    | 'pass'
    | 'fail'
    | 'partial'
    | 'unknown'
    | 'verified'
    | 'passed'
    | 'failed'
    | 'stale'
    | 'unverified'
    | 'none';
  outcome?: 'pass' | 'fail' | 'partial' | 'unknown';
  passed?: boolean;
  stale?: boolean;
  lastSeq?: number;
  lastRunAt?: string;
  command?: string;
  summary?: string;
  runs?: number;
}

export const VerificationProjectionSchema = z.object({
  byMethod: z.object({
    test: MethodStatusSchema,
    typecheck: MethodStatusSchema,
    lint: MethodStatusSchema,
    build: MethodStatusSchema,
    design: MethodStatusSchema.optional(),
    other: MethodStatusSchema.optional(),
  }),
});
export interface VerificationProjection {
  byMethod: {
    test: MethodStatus;
    typecheck: MethodStatus;
    lint: MethodStatus;
    build: MethodStatus;
    design: MethodStatus;
    other?: MethodStatus;
  };
  [key: string]: unknown;
}

export const CanvasDeltaVerificationTransitionSchema = z.object({
  method: VerificationMethodSchema,
  before: z.enum(['passed', 'failed', 'unverified', 'none']),
  after: z.enum(['passed', 'failed', 'unverified', 'none']),
  transition: z.enum(['✓ -> ?', '✓ -> ✗', '? -> ✓', '✗ -> ✓', '? -> ✗', 'unchanged']),
  targetFiles: z.array(z.string()).optional(),
  command: z.string().optional(),
  summary: z.string().optional(),
});
export interface CanvasDeltaVerificationTransition {
  method: 'test' | 'typecheck' | 'lint' | 'build' | 'design' | 'other';
  before: 'passed' | 'failed' | 'unverified' | 'none';
  after: 'passed' | 'failed' | 'unverified' | 'none';
  transition: '✓ -> ?' | '✓ -> ✗' | '? -> ✓' | '✗ -> ✓' | '? -> ✗' | 'unchanged';
  targetFiles?: string[];
  command?: string;
  summary?: string;
}

export const SessionLinksSchema = z.object({
  repositories: z
    .array(
      z.object({
        root: z.string(),
        status: z.string(),
      }),
    )
    .optional(),
  files: z
    .array(
      z.object({
        path: z.string(),
        relativePath: z.string().nullable(),
        status: z.string(),
        neighbours: z.array(
          z.object({
            direction: z.enum(['imports', 'imported-by']),
            edge: z.string(),
            nodeKind: z.string(),
            path: z.string().nullable(),
            name: z.string().nullable(),
            changed: z.boolean(),
            role: z
              .object({
                value: z.string().optional(),
                kind: z.string().optional(),
                rule: z.string(),
              })
              .nullable()
              .optional(),
          }),
        ),
      }),
    )
    .optional(),
  modules: z
    .array(
      z.object({
        dependents: z.array(
          z.object({
            edge: z.string(),
            module: z.object({
              name: z.string().nullable(),
              manifest: z.string(),
            }),
          }),
        ),
      }),
    )
    .optional(),
  crossLaneOverlaps: z.array(CrossLaneOverlapSchema).optional(),
  freshness: SessionFreshnessSchema.optional(),
});
export interface SessionLinks {
  repositories?: ReadonlyArray<{
    root: string;
    status: string;
  }>;
  files?: ReadonlyArray<{
    path: string;
    relativePath: string | null;
    status: string;
    neighbours: ReadonlyArray<{
      direction: 'imports' | 'imported-by';
      edge: string;
      nodeKind: string;
      path: string | null;
      name: string | null;
      changed: boolean;
      role?: { value?: string; kind?: string; rule: string } | null;
    }>;
  }>;
  modules?: ReadonlyArray<{
    dependents: ReadonlyArray<{
      edge: string;
      module: {
        name: string | null;
        manifest: string;
      };
    }>;
  }>;
  crossLaneOverlaps?: CrossLaneOverlap[];
  freshness?: SessionFreshness;
  [key: string]: unknown;
}

/**
 * Daemon ↔ client wire protocol. The client runs the same reducer as the daemon, so the wire
 * carries events (not view models): a snapshot to start from, then a stream of stored events.
 */

export const ExplanationStatusSchema = z.enum([
  'generating',
  'generated',
  'disabled',
  'unavailable',
  'failed',
]);
export type ExplanationStatus = z.infer<typeof ExplanationStatusSchema>;

export const SessionTrustStateSchema = z.enum(['verified', 'failed', 'unchecked', 'read-only']);
export type SessionTrustState = z.infer<typeof SessionTrustStateSchema>;

export const SessionTrustSummarySchema = z.object({
  state: SessionTrustStateSchema,
  /** The kind of check behind `verified`: say it, because a typecheck is no test run. */
  checkedBy: z.enum(['test', 'typecheck', 'build']).optional(),
  /** Count of distinct open warning rules (e.g. 2 instead of 149 repeated occurrences). */
  warningGroups: z.number().int().nonnegative(),
  /** Highest severity among open non-info warnings, when any exist. */
  highestSeverity: z.enum(['low', 'medium', 'high']).optional(),
  /** Plain human label of the top open warning (e.g. "Recursive force delete"). */
  topWarning: z.string().optional(),
  /** Number of times `topWarning` occurred when repeated. */
  topWarningCount: z.number().int().positive().optional(),
});
export type SessionTrustSummary = z.infer<typeof SessionTrustSummarySchema>;

/** Only its version is looked at. A row that cannot be read counts as missing, and its session stays. */
const SessionRowSchema = z
  .custom<SessionRow>(
    (row) => typeof row === 'object' && row !== null && typeof (row as SessionRow).v === 'number',
  )
  .optional()
  .catch(undefined);

/** Compact row for the session list; derived by the reducer, cached by the daemon. */
export const SessionSummarySchema = z.object({
  id: z.string(),
  provider: ProviderIdSchema,
  providerSessionId: z.string(),
  cwd: z.string(),
  repoRoot: z.string().optional(),
  worktree: WorktreeLaneInfoSchema.optional(),
  title: z.string().optional(),
  /**
   * Where `title` came from: the provider's own session title, or Salidium's fallback to the first
   * line of the first prompt. Absent on summaries written before the distinction existed, which a
   * reader that must not show prompt text treats as the prompt.
   */
  titleSource: z.enum(['provider', 'prompt']).optional(),
  model: z.string().optional(),
  entrypoint: z.string().optional(),
  /** Salidium's own enrichment session; hidden from the list. */
  internal: z.boolean().optional(),
  /**
   * Runtime outcome of optional explanation enrichment. This lives on the summary rather than in
   * `RunState`: a checkpointed "generating" would come back true after a restart with nothing
   * behind it. Disabled and unavailable are deliberately distinct from a failed agent call.
   */
  explanationStatus: ExplanationStatusSchema.optional(),
  status: SessionStatusSchema,
  startedAt: CanonicalTimestampSchema.optional(),
  lastEventAt: CanonicalTimestampSchema.optional(),
  endedAt: CanonicalTimestampSchema.optional(),
  latestSeq: z.number().int().nonnegative(),
  counts: z.object({
    turns: z.number().int().nonnegative(),
    toolCalls: z.number().int().nonnegative(),
    filesChanged: z.number().int().nonnegative(),
    /** Commands may have changed more files than `filesChanged` counts. */
    filesAtLeast: z.literal(true).optional(),
    linesAdded: z.number().int().nonnegative(),
    linesRemoved: z.number().int().nonnegative(),
    /**
     * False when some change's removed line count is unknown, so `linesRemoved` is a lower bound.
     * Absent in summaries written before it existed, when no provider could report such a change.
     */
    linesRemovedExact: z.boolean().optional(),
    /** A change was recorded without its lines, so both line counts are lower bounds. */
    linesUnknown: z.literal(true).optional(),
    reviewOpen: z.number().int().nonnegative(),
    remaining: z.number().int().nonnegative(),
  }),
  lastVerification: z
    .object({
      outcome: z.enum(['pass', 'fail', 'partial', 'unknown']),
      method: VerificationMethodSchema.optional(),
      scope: z.enum(['full', 'partial', 'unknown']).optional(),
      at: CanonicalTimestampSchema,
      /** observed = exit code seen; inferred = parsed summary / inferred exit. */
      epistemic: EpistemicSchema,
    })
    .optional(),
  trust: SessionTrustSummarySchema.optional(),
  freshness: SessionFreshnessSchema.optional(),
  /** What stands in the list, made out of the page of the session. */
  row: SessionRowSchema,
  /** When the person put the session away. */
  away: CanonicalTimestampSchema.optional(),
  /** Its record could not be read again after an update. */
  unreadable: z.literal(true).optional(),
});
export type SessionSummary = z.infer<typeof SessionSummarySchema>;

/**
 * GET /api/sessions/search?q=&limit= — a window over the session list, and what it is a window of.
 *
 * The list is capped: nobody wants 740 rows in the DOM, and a query has to reach the whole store
 * anyway, so matching happens in the daemon. That makes the cap something the panel has to be able
 * to *say*, which is what the two counts are for. Both are counted over the store, neither is
 * derived from the other, and they answer different questions: `matched` is how many rows the query
 * found, `total` is how many were searched. "500 of 740" and "nothing matches, 740 searched" each
 * need one of them, and neither number may be inferred from the other.
 */
export const SessionListSchema = z.object({
  /** The newest matching sessions, capped; `matched` says how many were left behind. */
  sessions: z.array(SessionSummarySchema),
  matched: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  /** Echoed back, so a response that arrives late is discarded rather than shown against newer typing. */
  query: z.string(),
});
export type SessionList = z.infer<typeof SessionListSchema>;

/** GET /api/sessions/rows?have= - the list of the new page: what changed since `have`. */
export const SessionLinesSchema = z.object({
  /** The run of the daemon and a number in it. After a restart everything comes again. */
  version: z.string(),
  /** So many sessions there are. The list holds `ids.length` of them. */
  total: z.number().int().nonnegative(),
  /** Sessions that are not read yet. */
  waiting: z.number().int().nonnegative(),
  /** All sessions of the list, the newest first. */
  ids: z.array(z.string()),
  /** With `row`, `away` and `unreadable`. All of them at the first time, then only what changed. */
  sessions: z.array(SessionSummarySchema),
});
export type SessionLines = z.infer<typeof SessionLinesSchema>;

export const StoredEventWireSchema = z.intersection(CanonicalEventSchema, StoredEventSchema);

/** GET /api/sessions/:id/snapshot */
export const SessionSnapshotSchema = z.object({
  summary: SessionSummarySchema,
  /** Opaque reducer state (typed in @salidium/core); the client trusts the reducer version. */
  state: z.unknown(),
  reducerVersion: z.string(),
  /** Sequence number the state reflects; stream from here. */
  seq: z.number().int().nonnegative(),
  /** Recent semantic changes for the history rail (full log via /changes). */
  changes: z.array(SemanticChangeSchema),
});
export type SessionSnapshot = z.infer<typeof SessionSnapshotSchema>;

/** Server-sent stream messages. */
export const StreamMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('event'), event: StoredEventWireSchema }),
  z.object({ type: z.literal('changes'), changes: z.array(SemanticChangeSchema) }),
  z.object({ type: z.literal('session'), summary: SessionSummarySchema }),
  z.object({ type: z.literal('sessionRemoved'), id: z.string() }),
  z.object({ type: z.literal('heartbeat'), at: CanonicalTimestampSchema }),
]);
export type StreamMessage = z.infer<typeof StreamMessageSchema>;

/**
 * A session stream refuses to go live when its persisted replay cannot bridge the requested
 * cursor. This JSON response is sent before SSE headers, so a client can replace all local state
 * with a fresh snapshot instead of remaining connected to a permanently stale view.
 */
export const StreamResnapshotRequiredSchema = z.object({
  error: z.literal('resnapshot-required'),
  reason: z.enum(['backlog-exceeded', 'history-gap', 'cursor-ahead']),
  sessionId: z.string(),
  after: z.number().int().min(-1),
  latestSeq: z.number().int().min(-1),
});
export type StreamResnapshotRequired = z.infer<typeof StreamResnapshotRequiredSchema>;

export const DaemonInfoSchema = z.object({
  name: z.literal('salidium'),
  version: z.string(),
  pid: z.number().int(),
  startedAt: CanonicalTimestampSchema,
  home: z.string(),
  authRealm: z.enum(['owner', 'companion-readonly']).optional(),
  providers: z.array(
    z.object({
      id: ProviderIdSchema,
      /** Descriptor-owned label. Optional so an older embedded daemon remains readable. */
      displayName: z.string().min(1).optional(),
      hooksInstalled: z.boolean(),
      /** Exact configuration state. Optional so clients can still read older daemons. */
      hookStatus: z.enum(['configured', 'not-configured', 'partial', 'invalid']).optional(),
      /** Codex owns trust approval; unknown is a reported state, not an assumption. */
      hookTrust: z
        .enum(['trusted', 'untrusted', 'modified', 'managed', 'unknown', 'not-applicable'])
        .optional(),
      sourcesWatched: z.number().int().nonnegative(),
    }),
  ),
});
export type DaemonInfo = z.infer<typeof DaemonInfoSchema>;

export const CollectionGapEpisodeSchema = z.object({
  reason: z.string(),
  provider: z.string().nullable(),
  event: z.string().nullable(),
  pressure: z.string().nullable(),
  firstDroppedAt: CanonicalTimestampSchema.nullable(),
  recoveredAt: CanonicalTimestampSchema.nullable(),
  /** Null means loss was observed but concurrent drops were intentionally not guessed. */
  exactCount: z.null(),
});
export type CollectionGapEpisode = z.infer<typeof CollectionGapEpisodeSchema>;

export const CollectionStatusSchema = z.object({
  observedAt: CanonicalTimestampSchema,
  state: z.enum(['active', 'paused']),
  pause: z
    .object({
      pausedAt: CanonicalTimestampSchema,
      expiresAt: CanonicalTimestampSchema,
      reason: z.enum(['manual', 'stop']),
    })
    .nullable(),
  queue: z.object({
    files: z.number().int().nonnegative(),
    bytes: z.number().int().nonnegative(),
    oldestAt: CanonicalTimestampSchema.nullable(),
  }),
  store: z.object({
    bytes: z.number().int().nonnegative().nullable(),
    retention: z
      .union([z.literal('forever'), z.literal(30), z.literal(90), z.literal(365)])
      .nullable(),
    lastIngestAt: CanonicalTimestampSchema.nullable(),
  }),
  health: z.enum(['healthy', 'attention', 'runaway']),
  gaps: z.object({
    active: z.array(CollectionGapEpisodeSchema),
    recovered: z.array(CollectionGapEpisodeSchema),
    omittedEpisodes: z.number().int().nonnegative(),
  }),
});
export type CollectionStatus = z.infer<typeof CollectionStatusSchema>;

export const CollectionControlRequestSchema = z.object({
  action: z.enum(['pause', 'resume']),
  /**
   * `manual` is a person asking for privacy: what happens until the resume is never recorded.
   * `stop` and `maintenance` only hold collection up, and the transcripts are caught up after them.
   */
  reason: z.enum(['manual', 'stop', 'maintenance']).optional(),
});
export type CollectionControlRequest = z.infer<typeof CollectionControlRequestSchema>;

/**
 * When Salidium asks a model to explain a session.
 *
 * Three stops rather than a switch, because frequency is the meaningful control: `turn` can run
 * many times within one session while `session` runs once at its end.
 *
 * `session` is not "the provider's session-end record" because providers do not emit one
 * consistently. It means the session has stopped: the end record, or thirty minutes of silence
 * after a turn ended, whichever comes first.
 */
export const ExplainerCadenceSchema = z.enum(['off', 'session', 'turn']);
export type ExplainerCadence = z.infer<typeof ExplainerCadenceSchema>;

/**
 * What writes Salidium's optional explanation: an installed agent CLI, or a local Ollama model
 * reached over loopback HTTP. `auto` follows the coding agent and never chooses `ollama`; the local
 * model is used only when it is named explicitly.
 */
export const ExplainerBackendSchema = z.enum(['auto', 'claude', 'codex', 'ollama']);
export type ExplainerBackend = z.infer<typeof ExplainerBackendSchema>;

/** A concrete writer, after `auto` has been resolved. */
export const ExplainerRouteBackendSchema = z.enum(['claude', 'codex', 'ollama']);
export type ExplainerRouteBackend = z.infer<typeof ExplainerRouteBackendSchema>;

/** One concrete route after availability, stored choice and environment overrides are applied. */
export const ExplainerRouteSchema = z.object({
  backend: ExplainerRouteBackendSchema.nullable(),
  /** A real model id, or the provider's explicitly labelled default. */
  model: z.string().min(1).max(120).nullable(),
});
export type ExplainerRoute = z.infer<typeof ExplainerRouteSchema>;

/** A model id is passed as one process argument, but control characters are still not UI text. */
export const ExplainerModelSchema = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .refine(
    (value) =>
      Array.from(value).every((character) => {
        const code = character.charCodeAt(0);
        return code >= 32 && code !== 127;
      }),
    'model names cannot contain control characters',
  );

/**
 * What Salidium observed its own explainer consume, in tokens.
 *
 * Tokens only, and deliberately: a currency figure is arithmetic over a price table rather than
 * something anyone observed, and on a subscription no dollar is charged at all. Anywhere money is
 * printed it has to be able to say both of those things, and a settings popover cannot.
 *
 * `messages` counts distinct API responses, not transcript records — one response is stamped onto
 * every record it was split across, so counting records can materially overstate the work.
 */
export const ExplainerUsageSchema = z.object({
  messages: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative(),
  cacheWriteTokens: z.number().int().nonnegative(),
});
export type ExplainerUsage = z.infer<typeof ExplainerUsageSchema>;

/**
 * GET /api/settings/explainer, and the answer to PUT of the same path.
 *
 * The stored choices travel separately from the concrete routes that will run. Process-level
 * environment values can lock the helper, model, or kill switch without erasing what the reader
 * chose in the interface, so removing an override restores those choices.
 *
 * `usage` is absent, never zeroed, when Salidium has observed nothing. `usageStatus` distinguishes
 * that from a one-time historical preparation without exposing archive contents.
 */
export const ExplainerSettingsSchema = z.object({
  cadence: ExplainerCadenceSchema,
  /** Stored choices, retained even when an environment override is in force. */
  backend: ExplainerBackendSchema,
  model: ExplainerModelSchema.nullable(),
  envOff: z.boolean(),
  backendLocked: z.boolean(),
  modelLocked: z.boolean(),
  /** The override actually in force; null means the environment disabled or invalidated it. */
  activeBackend: ExplainerBackendSchema.nullable(),
  activeModel: ExplainerModelSchema.nullable(),
  availableBackends: z.array(ExplainerRouteBackendSchema),
  routes: z.object({
    claudeCode: ExplainerRouteSchema,
    codex: ExplainerRouteSchema,
  }),
  /**
   * The local Ollama route, present when `ollama` is the backend in force. `endpoint` is the
   * loopback address Salidium will call, or null with `refused` naming why the configured host
   * was not accepted. Installed models are listed separately, because asking Ollama is a request.
   */
  ollama: z
    .object({
      endpoint: z.string().max(200).nullable(),
      refused: z.string().max(300).nullable(),
    })
    .optional(),
  usageStatus: z.enum(['ready', 'preparing']).optional(),
  usage: ExplainerUsageSchema.optional(),
});
export type ExplainerSettings = z.infer<typeof ExplainerSettingsSchema>;

/** PUT /api/settings/explainer */
export const ExplainerSettingsRequestSchema = z
  .object({
    cadence: ExplainerCadenceSchema.optional(),
    backend: ExplainerBackendSchema.optional(),
    model: ExplainerModelSchema.nullable().optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, 'at least one setting is required');
export type ExplainerSettingsRequest = z.infer<typeof ExplainerSettingsRequestSchema>;

/**
 * GET /api/settings/explainer/ollama-models: the models already installed in the local Ollama,
 * read from its `/api/tags`. Salidium never pulls a model; this is the whole list it offers.
 * `state` separates a refused host (not loopback) from an Ollama that did not answer.
 */
export const OllamaModelsSchema = z.object({
  state: z.enum(['ready', 'unreachable', 'refused']),
  endpoint: z.string().max(200).nullable(),
  models: z.array(ExplainerModelSchema).max(500),
  reason: z.string().max(300).nullable(),
});
export type OllamaModels = z.infer<typeof OllamaModelsSchema>;

/** Compatibility name for callers that only change the cadence. */
export const ExplainerCadenceRequestSchema = ExplainerSettingsRequestSchema;
export type ExplainerCadenceRequest = ExplainerSettingsRequest;

/**
 * The small, explicit profile a reader can ask Salidium to use for one personalized rendering.
 *
 * This is presentation guidance, not a second system prompt. One bounded note keeps the exact data
 * leaving the local process inspectable without making the reader classify their own experience.
 */
export const PersonalizationProfileSchema = z
  .object({
    /** Reader-authored presentation guidance. It is never treated as session evidence. */
    guidance: z.string().trim().max(800),
  })
  .strict();
export type PersonalizationProfile = z.infer<typeof PersonalizationProfileSchema>;

/** The daemon-owned profile, including the revision that invalidates ephemeral renderings. */
export const PersonalizationSettingsSchema = z
  .object({
    version: z.literal(2),
    enabled: z.boolean(),
    revision: z.string().min(1).max(80),
    profile: PersonalizationProfileSchema,
  })
  .strict()
  .refine(
    (settings) =>
      (settings.revision !== 'none' || (!settings.enabled && settings.profile.guidance === '')) &&
      (!settings.enabled || settings.profile.guidance !== ''),
    'enabled personalization requires guidance; the none revision is reserved for the disabled empty profile',
  );
export type PersonalizationSettings = z.infer<typeof PersonalizationSettingsSchema>;

/** PUT /api/settings/personalization replaces the complete profile atomically. */
export const PersonalizationSettingsRequestSchema = z
  .object({
    enabled: z.boolean(),
    profile: PersonalizationProfileSchema,
  })
  .strict()
  .refine(
    (settings) => !settings.enabled || settings.profile.guidance !== '',
    'enabled personalization requires guidance',
  );
export type PersonalizationSettingsRequest = z.infer<typeof PersonalizationSettingsRequestSchema>;

/**
 * A personalized explanation is presentation, not evidence. It deliberately lacks event ids,
 * provenance and a stored sequence: the daemon returns it to the requesting browser and never
 * ingests it into the append-only session log.
 */
export const PersonalizedExplanationSchema = ExplanationEventSchema.pick({
  basedOnSeq: true,
  model: true,
  what: true,
  why: true,
  how: true,
  approachChange: true,
})
  .extend({
    generatedAt: CanonicalTimestampSchema,
    profileRevision: z.string().min(1).max(80),
    analogies: z.object({
      why: z.string().max(300).nullable(),
      how: z.string().max(300).nullable(),
    }),
  })
  .strict();
export type PersonalizedExplanation = z.infer<typeof PersonalizedExplanationSchema>;

export const SessionAskCitationKindSchema = z.enum([
  'file',
  'check',
  'review',
  'claim',
  'turn',
  'command',
  'commit',
  'subagent',
  'caller',
]);
export type SessionAskCitationKind = z.infer<typeof SessionAskCitationKindSchema>;

export const SessionAskCitationSchema = z
  .object({
    id: z.string().min(1).max(32),
    kind: SessionAskCitationKindSchema,
    label: z.string().min(1).max(200),
    detail: z.string().max(400).optional(),
    ref: z.string().min(1).max(500).optional(),
    path: z.string().min(1).max(500).optional(),
    epistemic: EpistemicSchema,
  })
  .strict();
export type SessionAskCitation = z.infer<typeof SessionAskCitationSchema>;

export const SessionAskEvidencePointSchema = z
  .object({
    statement: z.string().min(1).max(500),
    citationIds: z.array(z.string().min(1).max(32)).max(8),
  })
  .strict();
export type SessionAskEvidencePoint = z.infer<typeof SessionAskEvidencePointSchema>;

export const SessionAskConfidenceSchema = z.enum(['supported', 'partial', 'insufficient']);
export type SessionAskConfidence = z.infer<typeof SessionAskConfidenceSchema>;

/**
 * POST /api/sessions/:id/ask request body.
 * Ephemeral single-turn synthesis over bounded, redacted session evidence.
 */
export const SessionAskRequestSchema = z
  .object({
    question: z.string().trim().min(2).max(400),
    focusPath: z.string().trim().min(1).max(500).optional(),
    priorQuestion: z.string().trim().min(2).max(240).optional(),
    priorRefs: z.array(z.string().trim().min(1).max(300)).max(8).optional(),
  })
  .strict();
export type SessionAskRequest = z.infer<typeof SessionAskRequestSchema>;

/**
 * Ephemeral model synthesis answer for one user question.
 * Never persisted into the session event log and never allowed to alter verdict, verification,
 * review, remaining items, or claim grounding.
 */
export const SessionAskResponseSchema = z
  .object({
    question: z.string().min(1).max(400),
    answer: z.string().min(1).max(2000),
    confidence: SessionAskConfidenceSchema,
    evidencePoints: z.array(SessionAskEvidencePointSchema).max(6),
    citations: z.array(SessionAskCitationSchema).max(24),
    gaps: z.array(z.string().min(1).max(300)).max(4),
    suggestedFollowUpForAgent: z.string().min(1).max(600).nullable(),
    epistemic: z.literal('explained'),
    model: z.string().min(1).max(120),
    backend: ExplainerRouteBackendSchema,
    basedOnSeq: z.number().int().min(-1),
    generatedAt: CanonicalTimestampSchema,
  })
  .strict();
export type SessionAskResponse = z.infer<typeof SessionAskResponseSchema>;

export const SessionAskErrorCodeSchema = z.enum([
  'local-only',
  'hosted-refused',
  'unavailable',
  'busy',
  'timeout',
  'failed',
]);
export type SessionAskErrorCode = z.infer<typeof SessionAskErrorCodeSchema>;
