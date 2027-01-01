import { z } from 'zod';
import { ProviderIdSchema } from './provenance.ts';
import { CanonicalTimestampSchema } from './timestamps.ts';
import { ExplainerBackendSchema } from './wire.ts';

/** Stable automation boundary for the local operations subsystem. */
export const OPERATIONS_CONTRACT_VERSION = 1 as const;
export const OPERATIONS_CONFIG_SCHEMA_VERSION = 1 as const;

export const RetentionDaysSchema = z.union([
  z.literal('forever'),
  z.literal(30),
  z.literal(90),
  z.literal(365),
]);
export type OperationsRetentionDays = z.infer<typeof RetentionDaysSchema>;

export const OperationalConfigSettingsSchema = z
  .object({
    history: z.object({ days: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER) }).strict(),
    retention: z.object({ days: RetentionDaysSchema }).strict(),
    git: z.object({ enabled: z.boolean() }).strict(),
    providers: z.object({ enabled: z.array(ProviderIdSchema).max(32) }).strict(),
    explainer: z
      .object({
        cadence: z.enum(['off', 'session', 'turn']),
        backend: ExplainerBackendSchema,
        model: z.string().trim().min(1).max(120).nullable(),
      })
      .strict(),
    health: z
      .object({
        sampleIntervalSeconds: z.number().int().min(5).max(300),
        historyMinutes: z.number().int().min(15).max(1440),
      })
      .strict(),
    alerts: z
      .object({
        queueAgeMinutes: z.number().int().min(1).max(10_080),
        queueGrowthFiles: z.number().int().min(1).max(1_000_000),
        databaseSizeBytes: z.number().int().min(1_048_576).max(Number.MAX_SAFE_INTEGER),
        cooldownMinutes: z.number().int().min(1).max(10_080),
        nativeNotifications: z.boolean(),
      })
      .strict(),
  })
  .strict();
export type OperationalConfigSettings = z.infer<typeof OperationalConfigSettingsSchema>;

/**
 * Only explicit choices are persisted. Missing fields continue to inherit shipped defaults, which
 * lets a later release improve a default without rewriting a value the user never chose.
 */
export const StoredOperationalConfigSchema = z
  .object({
    version: z.literal(OPERATIONS_CONFIG_SCHEMA_VERSION),
    revision: z.number().int().nonnegative(),
    updatedAt: CanonicalTimestampSchema,
    migratedFrom: z.enum(['settings-v0', 'sqlite-retention']).optional(),
    settings: z
      .object({
        history: z
          .object({ days: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional() })
          .strict()
          .optional(),
        retention: z.object({ days: RetentionDaysSchema.optional() }).strict().optional(),
        git: z.object({ enabled: z.boolean().optional() }).strict().optional(),
        providers: z
          .object({ enabled: z.array(ProviderIdSchema).max(32).optional() })
          .strict()
          .optional(),
        explainer: z
          .object({
            cadence: z.enum(['off', 'session', 'turn']).optional(),
            backend: ExplainerBackendSchema.optional(),
            model: z.string().trim().min(1).max(120).nullable().optional(),
          })
          .strict()
          .optional(),
        health: z
          .object({
            sampleIntervalSeconds: z.number().int().min(5).max(300).optional(),
            historyMinutes: z.number().int().min(15).max(1440).optional(),
          })
          .strict()
          .optional(),
        alerts: z
          .object({
            queueAgeMinutes: z.number().int().min(1).max(10_080).optional(),
            queueGrowthFiles: z.number().int().min(1).max(1_000_000).optional(),
            databaseSizeBytes: z
              .number()
              .int()
              .min(1_048_576)
              .max(Number.MAX_SAFE_INTEGER)
              .optional(),
            cooldownMinutes: z.number().int().min(1).max(10_080).optional(),
            nativeNotifications: z.boolean().optional(),
          })
          .strict()
          .optional(),
      })
      .strict(),
  })
  .strict();
export type StoredOperationalConfig = z.infer<typeof StoredOperationalConfigSchema>;

export const OperationalConfigPatchSchema = StoredOperationalConfigSchema.shape.settings.refine(
  (value) => Object.keys(value).length > 0,
  'at least one setting is required',
);
export type OperationalConfigPatch = z.infer<typeof OperationalConfigPatchSchema>;

export const ConfigValueSourceSchema = z.enum(['default', 'stored', 'environment']);
export type ConfigValueSource = z.infer<typeof ConfigValueSourceSchema>;

function effective<T extends z.ZodType>(value: T) {
  return z
    .object({
      value,
      source: ConfigValueSourceSchema,
      environment: z.string().optional(),
    })
    .strict();
}

/** A daemon up to 0.10.3 still sends `ui`, and it can run on for a while after an update. */
function withoutRetired(raw: unknown): unknown {
  const { values } = (raw ?? {}) as { values?: unknown };
  if (!values || typeof values !== 'object' || !('ui' in values)) return raw;
  const { ui: _, ...kept } = values;
  return { ...(raw as object), values: kept };
}

const CurrentEffectiveConfigSchema = z
  .object({
    contractVersion: z.literal(OPERATIONS_CONTRACT_VERSION),
    schemaVersion: z.literal(OPERATIONS_CONFIG_SCHEMA_VERSION),
    revision: z.number().int().nonnegative(),
    observedAt: CanonicalTimestampSchema,
    /** Stored changes that a currently running daemon cannot apply without rebuilding subsystems. */
    restartRequired: z.array(z.string()),
    values: z
      .object({
        history: z
          .object({ days: effective(z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)) })
          .strict(),
        retention: z.object({ days: effective(RetentionDaysSchema) }).strict(),
        git: z.object({ enabled: effective(z.boolean()) }).strict(),
        providers: z.object({ enabled: effective(z.array(ProviderIdSchema).max(32)) }).strict(),
        explainer: z
          .object({
            cadence: effective(z.enum(['off', 'session', 'turn'])),
            backend: effective(ExplainerBackendSchema),
            model: effective(z.string().trim().min(1).max(120).nullable()),
          })
          .strict(),
        health: z
          .object({
            sampleIntervalSeconds: effective(z.number().int().min(5).max(300)),
            historyMinutes: effective(z.number().int().min(15).max(1440)),
          })
          .strict(),
        alerts: z
          .object({
            queueAgeMinutes: effective(z.number().int().min(1).max(10_080)),
            queueGrowthFiles: effective(z.number().int().min(1).max(1_000_000)),
            databaseSizeBytes: effective(
              z.number().int().min(1_048_576).max(Number.MAX_SAFE_INTEGER),
            ),
            cooldownMinutes: effective(z.number().int().min(1).max(10_080)),
            nativeNotifications: effective(z.boolean()),
          })
          .strict(),
      })
      .strict(),
  })
  .strict();

export const EffectiveOperationalConfigSchema = z.preprocess(
  withoutRetired,
  CurrentEffectiveConfigSchema,
);
export type EffectiveOperationalConfig = z.infer<typeof EffectiveOperationalConfigSchema>;

export const MetricAvailabilitySchema = z.enum(['exact', 'unavailable']);

export const OperationsQueueMeasurementSchema = z
  .object({
    availability: MetricAvailabilitySchema,
    files: z.number().int().nonnegative().nullable(),
    bytes: z.number().int().nonnegative().nullable(),
    oldestAt: CanonicalTimestampSchema.nullable(),
    reason: z.string().optional(),
  })
  .strict();

export const OperationsStoreMeasurementSchema = z
  .object({
    availability: MetricAvailabilitySchema,
    databaseBytes: z.number().int().nonnegative().nullable(),
    walBytes: z.number().int().nonnegative().nullable(),
    totalBytes: z.number().int().nonnegative().nullable(),
    schemaVersion: z.number().int().nonnegative().nullable(),
    layoutVersion: z.number().int().nonnegative().nullable(),
    integrity: z.enum(['ok', 'failed', 'not-checked', 'unavailable']),
    retention: RetentionDaysSchema.nullable(),
    lastIngestAt: CanonicalTimestampSchema.nullable(),
  })
  .strict();

/*
 * What the local store is made of, in the terms the product already uses for its own parts.
 *
 * Deliberately not table names. A reader asking what is using three gigabytes is not asking which
 * b-tree; they are asking how much of it is the record of their work, how much is machinery, and
 * how much they can get back. `sessions` is the evidence, `checkpoints` is derived state that
 * exists to make replay fast, `provenance` is the per-record attribution that makes an event
 * traceable to the line it came from, and `structure` is the remainder: indexes and page overhead,
 * measured by difference rather than claimed precisely, because naming an index's size needs a
 * `dbstat` scan that costs more than the answer is worth.
 */
export const StorageCompositionPartSchema = z
  .object({
    key: z.enum(['sessions', 'checkpoints', 'provenance', 'structure', 'reusable']),
    bytes: z.number().int().nonnegative(),
  })
  .strict();
export type StorageCompositionPart = z.infer<typeof StorageCompositionPartSchema>;

export const StorageCompositionProjectSchema = z
  .object({
    /** Repository root, else working directory, else empty when the session recorded neither. */
    path: z.string(),
    sessions: z.number().int().nonnegative(),
    bytes: z.number().int().nonnegative(),
  })
  .strict();
export type StorageCompositionProject = z.infer<typeof StorageCompositionProjectSchema>;

/*
 * Measuring this reads every row header in the events table, which is ten seconds on a three
 * gigabyte store, so it is never computed on the health path and never on a timer. It is asked
 * for, it runs on a worker with its own read-only connection, and the answer carries the moment
 * it was true. `stale` is that answer still being shown after the store has moved on.
 */
export const StorageCompositionSchema = z
  .object({
    contractVersion: z.literal(OPERATIONS_CONTRACT_VERSION),
    state: z.enum(['absent', 'running', 'ready', 'failed']),
    computedAt: CanonicalTimestampSchema.nullable(),
    elapsedMs: z.number().int().nonnegative().nullable(),
    /** The database file at the moment of measurement, from page count and page size. */
    fileBytes: z.number().int().nonnegative().nullable(),
    sessions: z.number().int().nonnegative().nullable(),
    parts: z.array(StorageCompositionPartSchema),
    projects: z.array(StorageCompositionProjectSchema),
    /** Projects measured but not listed, so a truncated list can say so rather than imply totality. */
    projectsOmitted: z.number().int().nonnegative(),
    failure: z.string().max(500).nullable(),
  })
  .strict();
export type StorageComposition = z.infer<typeof StorageCompositionSchema>;

export const StorageDeletionScopeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('session'), sessionId: z.string().min(1).max(512) }).strict(),
  z.object({ kind: z.literal('project'), project: z.string().max(4096) }).strict(),
  z
    .object({
      kind: z.literal('retention'),
      days: z.union([z.literal(30), z.literal(90), z.literal(365)]),
    })
    .strict(),
  z.object({ kind: z.literal('all') }).strict(),
]);
export type StorageDeletionScope = z.infer<typeof StorageDeletionScopeSchema>;

export const StorageDeletionPreviewSchema = z
  .object({
    contractVersion: z.literal(OPERATIONS_CONTRACT_VERSION),
    scope: StorageDeletionScopeSchema,
    sessions: z.number().int().nonnegative(),
    eventCount: z.number().int().nonnegative(),
    bytes: z.number().int().nonnegative(),
    oldestAt: CanonicalTimestampSchema.nullable(),
    newestAt: CanonicalTimestampSchema.nullable(),
    /** Sessions older than a limit that stay, because their files may hold work not read yet. */
    kept: z.number().int().positive().optional(),
  })
  .strict();
export type StorageDeletionPreview = z.infer<typeof StorageDeletionPreviewSchema>;

export const StorageDeletionRequestSchema = z
  .object({
    scope: StorageDeletionScopeSchema,
    /** The exact session count shown in the preview, so a deletion confirms what was inspected. */
    expectedSessions: z.number().int().nonnegative().optional(),
  })
  .strict();
export type StorageDeletionRequest = z.infer<typeof StorageDeletionRequestSchema>;

export const StorageDeletionResultSchema = z
  .object({
    contractVersion: z.literal(OPERATIONS_CONTRACT_VERSION),
    scope: StorageDeletionScopeSchema,
    removedSessions: z.number().int().nonnegative(),
    removedEvents: z.number().int().nonnegative(),
    removedBytes: z.number().int().nonnegative(),
    oldestAt: CanonicalTimestampSchema.nullable(),
    newestAt: CanonicalTimestampSchema.nullable(),
    /** What is still there about those sessions, beside the store. Absent when nothing is. */
    leftBehind: z.array(z.string()).optional(),
    /** Sentences about what stays of the repositories themselves, or what went with them. */
    notes: z.array(z.string()).optional(),
  })
  .strict();
export type StorageDeletionResult = z.infer<typeof StorageDeletionResultSchema>;

export const StorageCompactResultSchema = z
  .object({
    contractVersion: z.literal(OPERATIONS_CONTRACT_VERSION),
    beforeBytes: z.number().int().nonnegative(),
    afterBytes: z.number().int().nonnegative(),
  })
  .strict();
export type StorageCompactResult = z.infer<typeof StorageCompactResultSchema>;

export const MaintenancePhaseSchema = z.enum([
  'idle',
  'pause',
  'drain',
  'checkpoint',
  'optimize',
  'verify',
  'resume',
  'completed',
  'failure',
  'recovery',
]);
export type MaintenancePhase = z.infer<typeof MaintenancePhaseSchema>;

export const MaintenanceStateSchema = z
  .object({
    version: z.literal(1),
    operationId: z.string().min(1),
    kind: z.enum(['queue-drain', 'storage-optimize', 'retention-compact']),
    phase: MaintenancePhaseSchema,
    startedAt: CanonicalTimestampSchema,
    updatedAt: CanonicalTimestampSchema,
    progress: z.number().min(0).max(1).nullable(),
    message: z.string().max(500),
    resumedFrom: MaintenancePhaseSchema.optional(),
    failure: z.string().max(1000).optional(),
  })
  .strict();
export type MaintenanceState = z.infer<typeof MaintenanceStateSchema>;

/**
 * Stored sessions being brought up to a new reducer in the background after an upgrade, with exact
 * counts. Absent from snapshots taken before it existed; null when nothing is left to update.
 */
export const HistoryUpdateSchema = z
  .object({
    state: z.enum(['running', 'paused']),
    sessionsUpdated: z.number().int().nonnegative(),
    sessionsTotal: z.number().int().nonnegative(),
    reducerVersion: z.string().min(1).max(32),
  })
  .strict();
export type HistoryUpdate = z.infer<typeof HistoryUpdateSchema>;

export const DerivedEstimateSchema = z
  .object({
    value: z.number().finite(),
    unit: z.enum(['files/minute', 'bytes/minute', 'seconds']),
    sampleWindowSeconds: z.number().positive(),
    samples: z.number().int().min(2),
    basis: z.literal('derived'),
  })
  .strict();

export const HookHealthSchema = z
  .object({
    id: ProviderIdSchema,
    name: z.string().min(1),
    detected: z.boolean(),
    configuration: z.enum(['configured', 'not-configured', 'partial', 'invalid', 'unavailable']),
    trust: z.enum(['trusted', 'untrusted', 'modified', 'managed', 'unknown', 'not-applicable']),
  })
  .strict();

export const OperationsGapSummarySchema = z
  .object({
    active: z.number().int().nonnegative(),
    recovered: z.number().int().nonnegative(),
    omitted: z.number().int().nonnegative(),
    latestFingerprint: z.string().nullable(),
    activeEpisodes: z.array(
      z.object({
        reason: z.string(),
        provider: z.string().nullable(),
        event: z.string().nullable(),
        pressure: z.string().nullable(),
        firstDroppedAt: CanonicalTimestampSchema.nullable(),
        recoveredAt: CanonicalTimestampSchema.nullable(),
        exactCount: z.null(),
      }),
    ),
    recoveredEpisodes: z.array(
      z.object({
        reason: z.string(),
        provider: z.string().nullable(),
        event: z.string().nullable(),
        pressure: z.string().nullable(),
        firstDroppedAt: CanonicalTimestampSchema.nullable(),
        recoveredAt: CanonicalTimestampSchema.nullable(),
        exactCount: z.null(),
      }),
    ),
  })
  .strict();

export const OperationsHealthSnapshotSchema = z
  .object({
    contractVersion: z.literal(OPERATIONS_CONTRACT_VERSION),
    observedAt: CanonicalTimestampSchema,
    overall: z.enum(['healthy', 'attention', 'critical']),
    daemon: z
      .object({
        state: z.enum(['running', 'unresponsive', 'stopped']),
        pid: z.number().int().positive().nullable(),
        startedAt: CanonicalTimestampSchema.nullable(),
        version: z.string().nullable(),
      })
      .strict(),
    collection: z
      .object({
        state: z.enum(['active', 'paused']),
        pausedAt: CanonicalTimestampSchema.nullable(),
        pauseExpiresAt: CanonicalTimestampSchema.nullable(),
        pauseReason: z.enum(['manual', 'stop']).nullable(),
      })
      .strict(),
    queue: OperationsQueueMeasurementSchema,
    store: OperationsStoreMeasurementSchema,
    gaps: OperationsGapSummarySchema,
    maintenance: MaintenanceStateSchema.nullable(),
    historyUpdate: HistoryUpdateSchema.nullable().optional(),
    hooks: z.array(HookHealthSchema),
    estimates: z
      .object({
        queueVelocity: DerivedEstimateSchema.nullable(),
        drainRate: DerivedEstimateSchema.nullable(),
        storageGrowth: DerivedEstimateSchema.nullable(),
        timeToEmpty: DerivedEstimateSchema.nullable(),
      })
      .strict(),
    history: z
      .object({
        retentionMinutes: z.number().int().positive(),
        retainedSamples: z.number().int().nonnegative(),
      })
      .strict(),
  })
  .strict();
export type OperationsHealthSnapshot = z.infer<typeof OperationsHealthSnapshotSchema>;

export const AlertKindSchema = z.enum([
  'queue-age',
  'queue-growth',
  'database-size',
  'collection-gap',
  'daemon-health',
  'maintenance-failure',
  'hook-trust-change',
]);
export type AlertKind = z.infer<typeof AlertKindSchema>;

export const LocalAlertSchema = z
  .object({
    id: z.string().min(1),
    deduplicationKey: z.string().min(1),
    kind: AlertKindSchema,
    severity: z.enum(['notice', 'warning', 'critical']),
    state: z.enum(['active', 'acknowledged', 'recovered']),
    title: z.string().min(1).max(160),
    detail: z.string().min(1).max(500),
    /*
     * What to say once the condition is over.
     *
     * Without these a recovered alert can only be shown in the words that announced it, and every
     * surface that renders one inherits the present tense: the macOS notification read "Recovered:
     * The durable queue is growing", which is the all-clear and the alarm in one line. Optional
     * because a ledger written before this field existed still has to parse; readers fall back to
     * `title` and `detail`.
     */
    recoveryTitle: z.string().min(1).max(160).optional(),
    recoveryDetail: z.string().min(1).max(500).optional(),
    firstSeenAt: CanonicalTimestampSchema,
    lastSeenAt: CanonicalTimestampSchema,
    lastTransitionAt: CanonicalTimestampSchema,
    acknowledgedAt: CanonicalTimestampSchema.nullable(),
    recoveredAt: CanonicalTimestampSchema.nullable(),
    notificationEligible: z.boolean(),
  })
  .strict();
export type LocalAlert = z.infer<typeof LocalAlertSchema>;

export const LocalAlertStateSchema = z
  .object({
    contractVersion: z.literal(OPERATIONS_CONTRACT_VERSION),
    observedAt: CanonicalTimestampSchema,
    active: z.array(LocalAlertSchema),
    recent: z.array(LocalAlertSchema),
  })
  .strict();
export type LocalAlertState = z.infer<typeof LocalAlertStateSchema>;

export const NoruTriadStatusSchema = z.object({
  installed: z.boolean().optional(),
  discovered: z.boolean().optional(),
  detected: z.boolean().optional(),
  mcpConfigured: z.boolean(),
  appPath: z.string().nullable().optional(),
  homeDir: z.string().optional(),
  configuredIn: z.array(z.string()).optional(),
  visualCapturesCount: z.number().int().nonnegative().optional(),
});

export interface NoruTriadStatus {
  installed?: boolean;
  discovered?: boolean;
  detected?: boolean;
  mcpConfigured: boolean;
  appPath?: string | null;
  homeDir?: string;
  configuredIn?: string[];
  visualCapturesCount?: number;
}

export const TriadStatusSchema = z.object({
  checkedAt: z.string().optional(),
  updatedAt: z.string().optional(),
  seorak: z.object({
    discovered: z.boolean().optional(),
    installed: z.boolean().optional(),
    detected: z.boolean().optional(),
    reachable: z.boolean(),
    url: z.string().optional(),
    endpoint: z.string().optional(),
    homeDir: z.string().optional(),
    lastCheckedAt: z.string().optional(),
    activeSessions: z.number().int().nonnegative().nullable().optional(),
    totalCostUsd: z.number().nonnegative().nullable().optional(),
    rateLimitHeadroomPct: z.number().min(0).max(100).nullable().optional(),
    lineSurvivalPct: z.number().min(0).max(100).nullable().optional(),
  }),
  palate: z.object({
    discovered: z.boolean().optional(),
    installed: z.boolean().optional(),
    detected: z.boolean().optional(),
    homeDir: z.string().optional(),
    mcpConfigured: z.boolean(),
    configuredIn: z.array(z.string()).optional(),
    designChecksCount: z.number().int().nonnegative().nullable().optional(),
    tasteProfileFound: z.boolean().optional(),
  }),
  noru: NoruTriadStatusSchema.optional(),
});

export interface TriadStatus {
  checkedAt?: string;
  updatedAt?: string;
  seorak: {
    discovered?: boolean;
    installed?: boolean;
    detected?: boolean;
    reachable: boolean;
    url?: string;
    endpoint?: string;
    homeDir?: string;
    lastCheckedAt?: string;
    activeSessions?: number | null;
    totalCostUsd?: number | null;
    rateLimitHeadroomPct?: number | null;
    lineSurvivalPct?: number | null;
  };
  palate: {
    discovered?: boolean;
    installed?: boolean;
    detected?: boolean;
    homeDir?: string;
    mcpConfigured: boolean;
    configuredIn?: string[];
    designChecksCount?: number | null;
    tasteProfileFound?: boolean;
  };
  noru?: NoruTriadStatus;
}

export const OperationsOverviewSchema = z
  .object({
    contractVersion: z.literal(OPERATIONS_CONTRACT_VERSION),
    config: EffectiveOperationalConfigSchema,
    health: OperationsHealthSnapshotSchema,
    alerts: LocalAlertStateSchema,
    triad: TriadStatusSchema.optional(),
  })
  .strict();
export type OperationsOverview = z.infer<typeof OperationsOverviewSchema>;

export const QueueEntrySchema = z
  .object({
    id: z.string().min(1),
    provider: z.string().nullable(),
    state: z.enum(['ready', 'processing', 'legacy', 'quarantined']),
    bytes: z.number().int().nonnegative(),
    queuedAt: CanonicalTimestampSchema,
  })
  .strict();

export const QueueInspectionSchema = z
  .object({
    contractVersion: z.literal(OPERATIONS_CONTRACT_VERSION),
    observedAt: CanonicalTimestampSchema,
    /** Files waiting to be stored. Quarantined files are excluded; nothing will drain them. */
    totalFiles: z.number().int().nonnegative().nullable(),
    totalBytes: z.number().int().nonnegative().nullable(),
    /** Files kept as evidence but set aside from the drain. Absent from older daemons. */
    quarantinedFiles: z.number().int().nonnegative().nullable().optional(),
    quarantinedBytes: z.number().int().nonnegative().nullable().optional(),
    /** Waiting entries first, then quarantined ones, each oldest first. */
    entries: z.array(QueueEntrySchema),
    entriesTruncated: z.boolean(),
    exactTotals: z.boolean(),
  })
  .strict();
export type QueueInspection = z.infer<typeof QueueInspectionSchema>;

export const DiagnosticManifestEntrySchema = z
  .object({
    name: z.string().min(1),
    description: z.string().min(1),
    maximumBytes: z.number().int().nonnegative(),
    redactions: z.array(z.string()),
  })
  .strict();

export const DiagnosticBundleManifestSchema = z
  .object({
    contractVersion: z.literal(OPERATIONS_CONTRACT_VERSION),
    bundleSchemaVersion: z.literal(1),
    createdAt: CanonicalTimestampSchema,
    privacy: z.literal('redacted-local-diagnostics'),
    excludes: z.array(z.string()),
    entries: z.array(DiagnosticManifestEntrySchema),
  })
  .strict();
export type DiagnosticBundleManifest = z.infer<typeof DiagnosticBundleManifestSchema>;
