import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  ConfigValueSource,
  EffectiveOperationalConfig,
  OperationalConfigPatch,
  OperationalConfigSettings,
  OperationsRetentionDays,
  StoredOperationalConfig,
} from '@salidium/protocol';
import {
  EffectiveOperationalConfigSchema,
  OperationalConfigPatchSchema,
  OperationalConfigSettingsSchema,
  StoredOperationalConfigSchema,
} from '@salidium/protocol';
import { readJsonFile, writePrivateJsonAtomic } from './files.ts';

export const DEFAULT_OPERATIONAL_CONFIG: OperationalConfigSettings = {
  history: { days: 7 },
  retention: { days: 'forever' },
  git: { enabled: true },
  providers: { enabled: ['claude-code', 'codex'] },
  explainer: { cadence: 'off', backend: 'auto', model: null },
  health: { sampleIntervalSeconds: 15, historyMinutes: 60 },
  alerts: {
    queueAgeMinutes: 10,
    queueGrowthFiles: 100,
    /*
     * Decimal, to pair with how the size is shown. Left at 5 GiB it read "warns at 5.37 GB", which
     * is not a number anyone chose, and the rail's own picker offered GiB steps that no longer
     * matched any label. This lowers the warning by about seven percent; it is a notice about a
     * local file, and `alerts.databaseSizeBytes` still overrides it.
     */
    databaseSizeBytes: 5 * 1000 * 1000 * 1000,
    cooldownMinutes: 30,
    nativeNotifications: false,
  },
};

export const OPERATIONAL_CONFIG_KEYS = [
  'history.days',
  'retention.days',
  'git.enabled',
  'providers.enabled',
  'explainer.cadence',
  'explainer.backend',
  'explainer.model',
  'health.sampleIntervalSeconds',
  'health.historyMinutes',
  'alerts.queueAgeMinutes',
  'alerts.queueGrowthFiles',
  'alerts.databaseSizeBytes',
  'alerts.cooldownMinutes',
  'alerts.nativeNotifications',
] as const;
export type OperationalConfigKey = (typeof OPERATIONAL_CONFIG_KEYS)[number];

export interface OperationalConfigRead {
  stored: StoredOperationalConfig;
  recoveredFromPrevious: boolean;
  migrated: boolean;
  warning?: string;
}

/**
 * Persistence seam for operational policy. The file implementation is deliberately local-only,
 * while callers depend on this contract so a hosted control plane can be added without teaching
 * the daemon or HTTP layer about a second source of truth.
 */
export interface OperationalConfigBackend {
  read(options?: { now?: Date; migrate?: boolean }): OperationalConfigRead;
  resolve(options?: {
    environment?: NodeJS.ProcessEnv;
    now?: Date;
    migrate?: boolean;
    retentionFallback?: OperationsRetentionDays;
  }): EffectiveOperationalConfig;
  update(
    patch: OperationalConfigPatch,
    options?: { expectedRevision?: number; now?: Date },
  ): StoredOperationalConfig;
  reset(
    key?: OperationalConfigKey,
    options?: { expectedRevision?: number; now?: Date },
  ): StoredOperationalConfig;
  migrateRetention(policy: OperationsRetentionDays, now?: Date): StoredOperationalConfig;
}

export function operationalConfigPaths(home: string) {
  return {
    current: join(home, 'operations-config.json'),
    previous: join(home, 'operations-config.previous.json'),
    legacy: join(home, 'settings.json'),
  };
}

function emptyConfig(now: Date, revision = 0): StoredOperationalConfig {
  return {
    version: 1,
    revision,
    updatedAt: now.toISOString(),
    settings: {},
  };
}

function legacySettings(path: string): OperationalConfigPatch | undefined {
  if (!existsSync(path)) return undefined;
  const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown> | null;
  if (!raw || typeof raw !== 'object') throw new Error('legacy settings are not an object');
  const cadence = raw.explainerCadence;
  const backend = raw.explainerBackend ?? 'auto';
  const model = raw.explainerModel ?? null;
  const parsed = OperationalConfigPatchSchema.safeParse({
    explainer: { cadence, backend, model },
  });
  if (!parsed.success) throw new Error('legacy explainer settings are invalid');
  return parsed.data;
}

/**
 * Up to 0.10.3 a file could hold `ui`, which said how much of this the page shows. Nothing reads it
 * any more, and the rest of the file counts as before.
 */
function withoutRetired(raw: unknown): unknown {
  const { settings } = (raw ?? {}) as { settings?: unknown };
  if (!settings || typeof settings !== 'object' || !('ui' in settings)) return raw;
  const { ui: _, ...kept } = settings;
  return { ...(raw as object), settings: kept };
}

/** Pure migration entrypoint so every supported historical shape is independently testable. */
export function migrateOperationalConfig(raw: unknown, now = new Date()): StoredOperationalConfig {
  const current = StoredOperationalConfigSchema.safeParse(withoutRetired(raw));
  if (current.success) return current.data;
  const legacy = raw as Record<string, unknown> | null;
  if (!legacy || typeof legacy !== 'object' || legacy.version !== 0)
    throw new Error('unsupported or invalid operational configuration');
  const patch = OperationalConfigPatchSchema.safeParse({
    explainer: {
      cadence: legacy.explainerCadence,
      backend: legacy.explainerBackend ?? 'auto',
      model: legacy.explainerModel ?? null,
    },
  });
  if (!patch.success) throw new Error('operational configuration v0 is invalid');
  return {
    version: 1,
    revision: 1,
    updatedAt: now.toISOString(),
    migratedFrom: 'settings-v0',
    settings: patch.data,
  };
}

export function readOperationalConfig(
  home: string,
  options: { now?: Date; migrate?: boolean } = {},
): OperationalConfigRead {
  const now = options.now ?? new Date();
  const paths = operationalConfigPaths(home);
  if (existsSync(paths.current)) {
    try {
      const raw = readJsonFile(paths.current);
      const stored = migrateOperationalConfig(raw, now);
      if ((raw as { version?: unknown }).version !== 1 && options.migrate) {
        writePrivateJsonAtomic(paths.current, stored, { previousPath: paths.previous });
        return { stored, recoveredFromPrevious: false, migrated: true };
      }
      return { stored, recoveredFromPrevious: false, migrated: false };
    } catch (primaryError) {
      if (existsSync(paths.previous)) {
        try {
          const stored = migrateOperationalConfig(readJsonFile(paths.previous), now);
          // The older copy may hold a shorter limit than the one in force, and a sweep cannot be
          // taken back. Without one here, the limit the store kept is used.
          delete stored.settings.retention;
          return {
            stored,
            recoveredFromPrevious: true,
            migrated: false,
            warning: `current configuration is invalid; using the recoverable previous copy (${String(primaryError)})`,
          };
        } catch {
          /* Report the primary failure below. */
        }
      }
      return {
        stored: emptyConfig(now),
        recoveredFromPrevious: false,
        migrated: false,
        warning: `configuration is invalid; safe defaults are in force (${String(primaryError)})`,
      };
    }
  }

  try {
    const legacy = legacySettings(paths.legacy);
    if (legacy) {
      const stored: StoredOperationalConfig = {
        ...emptyConfig(now, 1),
        migratedFrom: 'settings-v0',
        settings: legacy,
      };
      if (options.migrate) writePrivateJsonAtomic(paths.current, stored);
      return { stored, recoveredFromPrevious: false, migrated: Boolean(options.migrate) };
    }
  } catch (error) {
    return {
      stored: emptyConfig(now),
      recoveredFromPrevious: false,
      migrated: false,
      warning: `legacy settings are invalid; optional explanations are safely off (${String(error)})`,
    };
  }
  return { stored: emptyConfig(now), recoveredFromPrevious: false, migrated: false };
}

function entry<T>(
  value: T,
  source: ConfigValueSource,
  environment?: string,
): { value: T; source: ConfigValueSource; environment?: string } {
  return environment ? { value, source, environment } : { value, source };
}

function value<T>(stored: T | undefined, fallback: T) {
  return stored === undefined ? entry(fallback, 'default') : entry(stored, 'stored');
}

function parseNonnegativeDays(raw: string): number {
  const parsed = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(parsed) || parsed < 0)
    throw new Error(`SALIDIUM_HISTORY_DAYS must be a nonnegative whole number`);
  return parsed;
}

export function resolveOperationalConfig(
  home: string,
  options: {
    environment?: NodeJS.ProcessEnv;
    now?: Date;
    migrate?: boolean;
    retentionFallback?: OperationsRetentionDays;
  } = {},
): EffectiveOperationalConfig {
  const now = options.now ?? new Date();
  const env = options.environment ?? process.env;
  const { stored } = readOperationalConfig(home, { now, migrate: options.migrate });
  const s = stored.settings;
  const history = value(s.history?.days, DEFAULT_OPERATIONAL_CONFIG.history.days);
  const git = value(s.git?.enabled, DEFAULT_OPERATIONAL_CONFIG.git.enabled);
  const cadence = value(s.explainer?.cadence, DEFAULT_OPERATIONAL_CONFIG.explainer.cadence);
  const backend = value(s.explainer?.backend, DEFAULT_OPERATIONAL_CONFIG.explainer.backend);
  const model = value(s.explainer?.model, DEFAULT_OPERATIONAL_CONFIG.explainer.model);

  if (env.SALIDIUM_HISTORY_DAYS !== undefined) {
    history.value = parseNonnegativeDays(env.SALIDIUM_HISTORY_DAYS);
    history.source = 'environment';
    history.environment = 'SALIDIUM_HISTORY_DAYS';
  }
  if (env.SALIDIUM_NO_GIT !== undefined) {
    git.value = env.SALIDIUM_NO_GIT !== '1';
    git.source = 'environment';
    git.environment = 'SALIDIUM_NO_GIT';
  }
  if (env.SALIDIUM_EXPLAIN === '0') {
    cadence.value = 'off';
    cadence.source = 'environment';
    cadence.environment = 'SALIDIUM_EXPLAIN';
  } else if (env.SALIDIUM_EXPLAINER !== undefined) {
    const mode = env.SALIDIUM_EXPLAINER.trim().toLowerCase();
    if (!['auto', 'claude', 'codex', 'ollama', 'off'].includes(mode))
      throw new Error('SALIDIUM_EXPLAINER must be auto, claude, codex, ollama, or off');
    if (mode === 'off') {
      cadence.value = 'off';
      cadence.source = 'environment';
      cadence.environment = 'SALIDIUM_EXPLAINER';
    } else {
      backend.value = mode as 'auto' | 'claude' | 'codex' | 'ollama';
      backend.source = 'environment';
      backend.environment = 'SALIDIUM_EXPLAINER';
    }
  }
  if (env.SALIDIUM_EXPLAIN_MODEL !== undefined) {
    const parsed = OperationalConfigSettingsSchema.shape.explainer.shape.model.safeParse(
      env.SALIDIUM_EXPLAIN_MODEL,
    );
    if (!parsed.success) throw new Error('SALIDIUM_EXPLAIN_MODEL must be a valid model name');
    model.value = parsed.data;
    model.source = 'environment';
    model.environment = 'SALIDIUM_EXPLAIN_MODEL';
  }

  return EffectiveOperationalConfigSchema.parse({
    contractVersion: 1,
    schemaVersion: 1,
    revision: stored.revision,
    observedAt: now.toISOString(),
    restartRequired: [],
    values: {
      history: { days: history },
      retention: {
        days: value(
          s.retention?.days,
          options.retentionFallback ?? DEFAULT_OPERATIONAL_CONFIG.retention.days,
        ),
      },
      git: { enabled: git },
      providers: {
        enabled: value(s.providers?.enabled, DEFAULT_OPERATIONAL_CONFIG.providers.enabled),
      },
      explainer: { cadence, backend, model },
      health: {
        sampleIntervalSeconds: value(
          s.health?.sampleIntervalSeconds,
          DEFAULT_OPERATIONAL_CONFIG.health.sampleIntervalSeconds,
        ),
        historyMinutes: value(
          s.health?.historyMinutes,
          DEFAULT_OPERATIONAL_CONFIG.health.historyMinutes,
        ),
      },
      alerts: {
        queueAgeMinutes: value(
          s.alerts?.queueAgeMinutes,
          DEFAULT_OPERATIONAL_CONFIG.alerts.queueAgeMinutes,
        ),
        queueGrowthFiles: value(
          s.alerts?.queueGrowthFiles,
          DEFAULT_OPERATIONAL_CONFIG.alerts.queueGrowthFiles,
        ),
        databaseSizeBytes: value(
          s.alerts?.databaseSizeBytes,
          DEFAULT_OPERATIONAL_CONFIG.alerts.databaseSizeBytes,
        ),
        cooldownMinutes: value(
          s.alerts?.cooldownMinutes,
          DEFAULT_OPERATIONAL_CONFIG.alerts.cooldownMinutes,
        ),
        nativeNotifications: value(
          s.alerts?.nativeNotifications,
          DEFAULT_OPERATIONAL_CONFIG.alerts.nativeNotifications,
        ),
      },
    },
  });
}

function mergePatch(
  settings: StoredOperationalConfig['settings'],
  patch: OperationalConfigPatch,
): StoredOperationalConfig['settings'] {
  const next = structuredClone(settings);
  for (const group of Object.keys(patch) as Array<keyof OperationalConfigPatch>) {
    const change = patch[group];
    if (!change) continue;
    if (!next[group]) next[group] = {};
    Object.assign(next[group] as object, change);
  }
  return next;
}

export function updateOperationalConfig(
  home: string,
  patch: OperationalConfigPatch,
  options: { expectedRevision?: number; now?: Date } = {},
): StoredOperationalConfig {
  const now = options.now ?? new Date();
  const parsed = OperationalConfigPatchSchema.parse(patch);
  const read = readOperationalConfig(home, { now, migrate: true });
  const current = read.stored;
  if (options.expectedRevision !== undefined && options.expectedRevision !== current.revision)
    throw new Error(`configuration changed (expected revision ${options.expectedRevision})`);
  const next: StoredOperationalConfig = {
    version: 1,
    revision: current.revision + 1,
    updatedAt: now.toISOString(),
    settings: mergePatch(current.settings, parsed),
  };
  StoredOperationalConfigSchema.parse(next);
  const paths = operationalConfigPaths(home);
  writePrivateJsonAtomic(paths.current, next, {
    ...(read.warning ? {} : { previousPath: paths.previous }),
  });
  return next;
}

/** One-time bridge from the schema-6 SQLite metadata setting into the versioned configuration. */
export function migrateRetentionPolicy(
  home: string,
  policy: OperationsRetentionDays,
  now = new Date(),
): StoredOperationalConfig {
  const read = readOperationalConfig(home, { now, migrate: true });
  const current = read.stored;
  if (current.settings.retention?.days !== undefined) return current;
  const next: StoredOperationalConfig = {
    ...current,
    revision: current.revision + 1,
    updatedAt: now.toISOString(),
    migratedFrom: current.migratedFrom ?? 'sqlite-retention',
    settings: mergePatch(current.settings, { retention: { days: policy } }),
  };
  const paths = operationalConfigPaths(home);
  writePrivateJsonAtomic(paths.current, next, {
    ...(read.warning ? {} : { previousPath: paths.previous }),
  });
  return next;
}

/**
 * What names one state of the file that Salidium wrote. A revision alone does not: when an older copy
 * was put back, or the file was lost, the numbers after it are given out a second time.
 */
export function configurationStamp({
  revision,
  updatedAt,
}: Pick<StoredOperationalConfig, 'revision' | 'updatedAt'>): string {
  return revision === 0 ? '0' : `${revision} ${updatedAt}`;
}

/** The copy of the retention policy the store keeps for its own sweeps. */
export interface RetentionCopy {
  retentionPolicy(): OperationsRetentionDays;
  retentionAgreement(): 'agreed' | 'changed' | 'unset';
  retentionStamp(): string | undefined;
  agreeRetentionPolicy(policy: OperationsRetentionDays, stamp?: string): void;
}

function longerRetention(
  a: OperationsRetentionDays,
  b: OperationsRetentionDays,
): OperationsRetentionDays {
  if (a === 'forever' || b === 'forever') return 'forever';
  return a > b ? a : b;
}

interface RetentionDecision {
  days: OperationsRetentionDays;
  /** The limit in the file, when it has one that can be read. */
  file: OperationsRetentionDays | undefined;
  /** One of the two was written alone, and they name different limits. */
  differs: boolean;
  stamp: string | undefined;
}

function decideRetention(
  read: OperationalConfigRead,
  store: Omit<RetentionCopy, 'agreeRetentionPolicy'>,
): RetentionDecision {
  const agreed = store.retentionStamp();
  // A damaged file has no stamp to go by.
  const stamp = read.warning ? agreed : configurationStamp(read.stored);
  const file = read.stored.settings.retention?.days;
  const kept = store.retentionPolicy();
  const agreement = store.retentionAgreement();
  // Any other file than the one agreed on, an older one too: an older copy that a person put back
  // holds what was chosen before the last choice.
  const alone = agreement === 'changed' || (agreement === 'agreed' && stamp !== agreed);
  if (file === undefined) {
    // Version 0.9.0 took a limit that was put back to its default out of the file alone. A file that
    // was only just made from an older one, or is not there, never had a limit to take out.
    const { revision: written, migratedFrom } = read.stored;
    const changed = !read.warning && written > (migratedFrom === undefined ? 0 : 1);
    const reset = DEFAULT_OPERATIONAL_CONFIG.retention.days;
    const differs = alone && changed && kept !== reset;
    return { days: differs ? longerRetention(reset, kept) : kept, file, differs, stamp };
  }
  // A store that was never given a limit holds only the default, which nobody chose over the file.
  const differs = file !== kept && alone;
  return { days: differs ? longerRetention(file, kept) : file, file, differs, stamp };
}

/** The limit that `reconcileRetention` would settle on, read without writing anything. */
export function retentionInForce(
  backend: Pick<OperationalConfigBackend, 'read'>,
  store: Omit<RetentionCopy, 'agreeRetentionPolicy'>,
): OperationsRetentionDays {
  return decideRetention(backend.read(), store).days;
}

/**
 * Brings the file and the store to one limit. The file decides, except when one of the two was
 * written alone: there the longer one is kept, because what a shorter one deletes does not come back.
 * Version 0.9.0 did that. It wrote the store when the limit there is not the one agreed on. The file
 * is another one when its stamp is not the one agreed on, which a person who edits it by hand does
 * not change. A new store has no limit of its own. Returns the two limits when they differed in that
 * way.
 *
 * Whatever deletes by age calls this first, each time, since the file can be edited while Salidium
 * runs. Whatever only names the limit asks `retentionInForce`.
 */
export function reconcileRetention(
  backend: Pick<OperationalConfigBackend, 'read' | 'update' | 'migrateRetention'>,
  store: RetentionCopy,
): { file: OperationsRetentionDays; store: OperationsRetentionDays } | undefined {
  const read = backend.read({ migrate: true });
  const kept = store.retentionPolicy();
  const { days, file, differs, stamp } = decideRetention(read, store);
  const agree = (written: StoredOperationalConfig | undefined) =>
    store.agreeRetentionPolicy(days, written ? configurationStamp(written) : stamp);
  if (file === undefined) {
    // A damaged file is left as it is for the person to repair, and the store's limit holds.
    const written =
      !read.warning && days !== DEFAULT_OPERATIONAL_CONFIG.retention.days
        ? backend.migrateRetention(days)
        : undefined;
    agree(written);
    return differs ? { file: DEFAULT_OPERATIONAL_CONFIG.retention.days, store: kept } : undefined;
  }
  agree(days === file ? undefined : backend.update({ retention: { days } }));
  return differs ? { file, store: kept } : undefined;
}

/**
 * Records a retention choice. The configuration file decides and the store's copy follows, because
 * every start copies the file over the store: a choice written only to the store lasts until then.
 */
export function chooseRetentionPolicy(
  home: string,
  store: Pick<RetentionCopy, 'agreeRetentionPolicy'>,
  policy: OperationsRetentionDays,
): void {
  const written = updateOperationalConfig(home, { retention: { days: policy } });
  store.agreeRetentionPolicy(policy, configurationStamp(written));
}

/**
 * Returns the store's copy to the shipped default when a reset removes the stored choice. An absent
 * choice is otherwise read as one made before the configuration file existed, and the limit the
 * person just removed would be migrated back out of the store.
 */
export function resetRetentionCopy(
  store: Pick<RetentionCopy, 'agreeRetentionPolicy'>,
  key?: OperationalConfigKey,
): void {
  if (key === undefined || key === 'retention.days')
    store.agreeRetentionPolicy(DEFAULT_OPERATIONAL_CONFIG.retention.days);
}

function patchForKey(key: OperationalConfigKey, input: unknown): OperationalConfigPatch {
  const [group, field] = key.split('.') as [keyof OperationalConfigPatch, string];
  return { [group]: { [field]: input } } as OperationalConfigPatch;
}

export function setOperationalConfigValue(
  home: string,
  key: OperationalConfigKey,
  input: unknown,
  options: { expectedRevision?: number; now?: Date } = {},
): StoredOperationalConfig {
  return updateOperationalConfig(home, patchForKey(key, input), options);
}

export function resetOperationalConfig(
  home: string,
  key?: OperationalConfigKey,
  options: { expectedRevision?: number; now?: Date } = {},
): StoredOperationalConfig {
  const now = options.now ?? new Date();
  const read = readOperationalConfig(home, { now, migrate: true });
  const current = read.stored;
  if (options.expectedRevision !== undefined && options.expectedRevision !== current.revision)
    throw new Error(`configuration changed (expected revision ${options.expectedRevision})`);
  const settings = structuredClone(current.settings);
  if (key) {
    const [group, field] = key.split('.') as [keyof typeof settings, string];
    const target = settings[group] as Record<string, unknown> | undefined;
    if (target) {
      delete target[field];
      if (Object.keys(target).length === 0) delete settings[group];
    }
  } else {
    for (const group of Object.keys(settings) as Array<keyof typeof settings>)
      delete settings[group];
  }
  const next: StoredOperationalConfig = {
    version: 1,
    revision: current.revision + 1,
    updatedAt: now.toISOString(),
    settings,
  };
  const paths = operationalConfigPaths(home);
  writePrivateJsonAtomic(paths.current, next, {
    ...(read.warning ? {} : { previousPath: paths.previous }),
  });
  return next;
}

export function isOperationalConfigKey(value: string): value is OperationalConfigKey {
  return (OPERATIONAL_CONFIG_KEYS as readonly string[]).includes(value);
}

export function createFileOperationalConfigBackend(home: string): OperationalConfigBackend {
  return {
    read: (options) => readOperationalConfig(home, options),
    resolve: (options) => resolveOperationalConfig(home, options),
    update: (patch, options) => updateOperationalConfig(home, patch, options),
    reset: (key, options) => resetOperationalConfig(home, key, options),
    migrateRetention: (policy, now) => migrateRetentionPolicy(home, policy, now),
  };
}
