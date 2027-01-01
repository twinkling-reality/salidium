import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { claudeCodeProvider } from '@salidium/adapter-claude-code';
import { codexProvider } from '@salidium/adapter-codex';
import { type ProviderDescriptor, ProviderRegistry } from '@salidium/adapter-kit';
import { openCodeProvider } from '@salidium/adapter-opencode';
import type { ExperimentalContractEntry } from '@salidium/consumer-contract';
import { REDUCER_VERSION, redactAlways } from '@salidium/core';
import { projectMapContractEntry } from '@salidium/project-map';
import {
  type CollectionStatus,
  type DaemonInfo,
  type EffectiveOperationalConfig,
  type ExplainerBackend,
  type ExplainerCadence,
  type ExplainerSettings,
  type ExplainerSettingsRequest,
  type HistoryUpdate,
  type LoginStart,
  type OllamaModels,
  OPERATIONS_CONTRACT_VERSION,
  type OperationalConfigPatch,
  type OperationsHealthSnapshot,
  type OperationsOverview,
  PROTOCOL_VERSION,
  parseSessionId,
  type StorageComposition,
  type StoredOperationalConfig,
} from '@salidium/protocol';
import { companionConfigReader } from './companion/config.ts';
import { CompanionCredentialVerifier } from './companion/credentials.ts';
import { type CompanionStatus, createCompanionListener } from './companion/listener.ts';
import { type DaemonConfig, daemonPaths, resolveDaemonConfig } from './config/daemonConfig.ts';
import { deleteTerms, savedTerms } from './config/personalization.ts';
import { ConsumerCredentialVerifier } from './consumer/credentials.ts';
import {
  consumerDiscovery,
  experimentalContracts,
  removeConsumerDiscovery,
  writeConsumerDiscovery,
} from './consumer/discovery.ts';
import { createConsumerRoutes } from './consumer/routes.ts';
import { type BarringMode, emptyAsked } from './enrich/askAnother.ts';
import {
  type AnotherAgentDeps,
  ASKS_ANOTHER_AGENT,
  cleanOlderAnswers,
  connectAnotherAgent,
} from './enrich/connectAnother.ts';
import {
  effectiveExplainerMode,
  endHelpers,
  explainedConfiguration,
} from './enrich/explainerBackends.ts';
import { listOllamaModels } from './enrich/ollamaBackend.ts';
import { structuralFindingsAllowed } from './enrich/structuralScope.ts';
import { FileLocationEnricher } from './enrichers/fileLocation.ts';
import { GitSnapshotEnricher } from './enrichers/gitSnapshot.ts';
import { SharedFolderEnricher } from './enrichers/sharedFolder.ts';
import { createExplorerRoutes } from './explorer/routes.ts';
import {
  COLLECTION_GAP_LEDGER_FILE,
  FORGOTTEN_SESSION,
  recordCollectionGap,
} from './ingest/collectionGaps.ts';
import {
  checkImportReach,
  expireCollectionPause,
  noteReadUntil,
  observeCollectionStatus,
  type PauseReason,
  pauseCollection,
  pausedSince,
  readCollectionPause,
  readPausedIntervals,
  readRecordingGaps,
  resumeCollection,
} from './ingest/collectionState.ts';
import {
  connectBuiltInHooks,
  disconnectBuiltInHooks,
  type HookConfigurationInspection,
  inspectBuiltInHooks,
} from './ingest/hookConfiguration.ts';
import { HookIngress } from './ingest/hookIngress.ts';
import {
  HOOK_BREAKER_FILE,
  HOOK_PAUSE_FILE,
  HOOK_SHED_FIRST_FILE,
  HOOK_SHED_RETAIN_FILE,
  HOOK_SHED_SECOND_FILE,
} from './ingest/limits.ts';
import { writeRelayScript } from './ingest/relayScript.ts';
import { StoreTailer } from './ingest/storeTailer.ts';
import { TranscriptTailer } from './ingest/transcriptTailer.ts';
import { TriadBridge } from './integrations/triadBridge.ts';
import { createSessionLinks } from './links/sessionLinks.ts';
import { createLogger } from './logging/logger.ts';
import {
  type AlertSink,
  acknowledgeLocalAlert,
  evaluateLocalAlerts,
  readLocalAlerts,
} from './operations/alerts.ts';
import {
  configurationStamp,
  createFileOperationalConfigBackend,
  DEFAULT_OPERATIONAL_CONFIG,
  isOperationalConfigKey,
  operationalConfigPaths,
  readOperationalConfig,
  reconcileRetention,
  resetRetentionCopy,
  retentionInForce,
  updateOperationalConfig,
} from './operations/configuration.ts';
import { shortOfRoom } from './operations/diskRoom.ts';
import { writePrivateJsonAtomic } from './operations/files.ts';
import {
  createHealthSnapshot,
  inspectQueue,
  oldestWaitingAt,
  retainHealthSample,
} from './operations/health.ts';
import {
  maintenanceRuns,
  readMaintenanceState,
  runQueueDrainMaintenance,
  runRetentionCompactionMaintenance,
} from './operations/maintenance.ts';
import { NativeAlertSink } from './operations/nativeNotifications.ts';
import { ProjectMapCache } from './projectMap/cache.ts';
import { locateObjectStore } from './projectMap/gitObjects.ts';
import { mainRootOf } from './projectMap/mainRoot.ts';
import { allowRepository, listOptedInRepositories, revokeRepository } from './projectMap/optIn.ts';
import { createProjectMapRoutes } from './projectMap/routes.ts';
import { DaemonProjectMapService } from './projectMap/service.ts';
import { createHttpServer, type HttpServerDeps } from './server/httpServer.ts';
import { RawRecords } from './server/rawRecord.ts';
import { HistoryCleaning } from './sessions/historyCleaning.ts';
import { HistoryWarmup } from './sessions/historyWarmup.ts';
import { RecentChecks } from './sessions/recentChecks.ts';
import { FULL_DISK_POLL_MS } from './sessions/rest.ts';
import { effectiveCadence } from './sessions/sessionCoordinator.ts';
import { SessionPages } from './sessions/sessionPage.ts';
import { SessionRegistry } from './sessions/sessionRegistry.ts';
import { WordKeeper } from './sessions/wordKeeper.ts';
import { agentsThatReport } from './setup/agents.ts';
import { finishSetup, noteFirstStart, setupIsPending } from './setup/firstStart.ts';
import { bytesPerDay } from './setup/pace.ts';
import { compactionShortage } from './storage/compactionRoom.ts';
import {
  eraseCodeCopies,
  eraseCopies,
  stoppedAfterCopies,
  withCopies,
} from './storage/eraseCopies.ts';
import {
  eraseExplorerRecord,
  eraseOutsideStore,
  REST_IS_ERASED_LATER,
} from './storage/eraseOutside.ts';
import { waitForHistory } from './storage/historyClaim.ts';
import { inspectStoreLayout, removeStaleStoreCopies } from './storage/optimizeStore.ts';
import type {
  AppliedStorageDeletion,
  RetentionDays,
  SalidiumStoreFactory,
} from './storage/salidiumStore.ts';
import { createSqliteStore, SCHEMA_VERSION } from './storage/sqliteStore.ts';
import { tellDamage } from './storage/storeDamage.ts';
import {
  diskIsFull,
  storeIsLocked,
  type WriteFailure,
  writeFailure,
} from './storage/writeFailure.ts';

export interface DaemonHandle {
  config: DaemonConfig;
  port: number;
  token: string;
  registry: SessionRegistry;
  hooks: HookIngress;
  tailer: TranscriptTailer;
  collectionStatus(): CollectionStatus;
  operationsSnapshot(): OperationsHealthSnapshot;
  pauseCollection(reason?: PauseReason): CollectionStatus;
  resumeCollection(): CollectionStatus;
  companionStatus(): CompanionStatus;
  stop(): Promise<void>;
}

export interface DaemonJson {
  pid: number;
  port: number;
  token: string;
  startedAt: string;
  version: string;
  /** Absent on old daemon records; callers must restart before using a mismatched runtime. */
  protocolVersion?: string;
  storeSchemaVersion?: number;
}

export type StartDaemonOptions = Partial<DaemonConfig> & {
  version?: string;
  /**
   * Explicit adapter set for an embedding application. Salidium never searches a project or
   * node_modules for executable plug-ins; callers must load and pass reviewed descriptors.
   */
  providerDescriptors?: readonly ProviderDescriptor[];
  /**
   * Experimental local contracts to list in consumer discovery, given the port the daemon listens
   * on. Called once, after the port is known, so `consumer.json` and the discovery endpoint agree
   * for the instance's whole life. Defaults to none.
   */
  experimentalContracts?: (context: { port: number }) => readonly unknown[];
  /**
   * Called once when `daemon.json` is gone or names another process, as after somebody deleted the
   * Salidium folder. No command can find this daemon any more, so the process should end.
   */
  onOrphaned?: () => void;
  /** How long to wait for another Salidium that is ending on the same history. */
  historyWaitMs?: number;
  /** Test seam: false leaves stored sessions to be re-derived on first open only. */
  historyWarmup?: boolean;
  /** Internal persistence seam; SQLite is the production authority and default. */
  storeFactory?: SalidiumStoreFactory;
  /** Test/embedding seam; the native desktop sink is used when notification policy enables it. */
  alertSink?: AlertSink;
  /** Test/embedding seam. Production retention sweeps run once per hour. */
  retentionSweepIntervalMs?: number;
  /** Test/embedding seam. How long the update of the history waits at most for the first reading. */
  historyUpdateWaitMs?: number;
  /** Test/fixture seam for the one derivation that reads the wall clock; see `CoordinatorOptions.now`. */
  now?: () => number;
  /**
   * Offers the setup in a folder that is new. Without it the setup never comes up by itself, and
   * nothing here can make Salidium start at login.
   */
  setup?: { login?: LoginStartControl };
  /** Test seam: lets another agent be asked, on this system and in this environment. */
  askAnother?: Partial<Pick<AnotherAgentDeps['computer'], 'environment' | 'platform'>>;
};

/** How this copy of the program is started when somebody logs in. */
export interface LoginStartControl {
  state(): LoginStart;
  set(on: boolean): Promise<void>;
}

/*
 * Every built-in is registered; `providers.enabled` in the operations config decides which are
 * read. OpenCode is registered but not enabled by default.
 */
const BUILT_IN_PROVIDERS: readonly ProviderDescriptor[] = [
  claudeCodeProvider,
  codexProvider,
  openCodeProvider,
];
/** Nothing recorded for this long: a moment in which writing the store anew disturbs nobody. */
const QUIET_BEFORE_REBUILD_MS = 30_000;
const HISTORY_UPDATE_WAIT_MS = 10 * 60_000;
const DEFAULT_RETENTION_SWEEP_INTERVAL_MS = 60 * 60_000;

const require = createRequire(import.meta.url);
const VERSION: string = (() => {
  try {
    return (require('../package.json') as { version: string }).version;
  } catch {
    return '0.0.0';
  }
})();

/**
 * Compatibility view of the explainer choices that outlive a restart.
 *
 * Operational choices live in the versioned `operations-config.json`, separate from
 * `daemon.json`: that file is written fresh on every start so the CLI and hook relay can locate a
 * running daemon. The compatibility type remains for the older explainer API surface.
 *
 * Not in `daemon.json`'s directory config either. `DaemonConfig` is resolved from flags and the
 * environment on each start: it describes how this process was launched, and a stop the reader
 * picked in a browser is not that.
 */
export interface StoredSettings {
  explainerCadence: ExplainerCadence;
  explainerBackend: ExplainerBackend;
  explainerModel: string | null;
}

/**
 * Compatibility projection for callers that predate the versioned operational configuration.
 * The legacy settings file is read only by the migration in `readOperationalConfig`; every new
 * write has one authority and a recoverable previous copy.
 */
export function readSettings(home: string, onInvalid?: (reason: string) => void): StoredSettings {
  const read = readOperationalConfig(home, { migrate: true });
  if (read.warning) onInvalid?.(read.warning);
  return {
    explainerCadence:
      read.stored.settings.explainer?.cadence ?? DEFAULT_OPERATIONAL_CONFIG.explainer.cadence,
    explainerBackend:
      read.stored.settings.explainer?.backend ?? DEFAULT_OPERATIONAL_CONFIG.explainer.backend,
    explainerModel:
      read.stored.settings.explainer?.model ?? DEFAULT_OPERATIONAL_CONFIG.explainer.model,
  };
}

export function writeSettings(home: string, settings: StoredSettings): void {
  updateOperationalConfig(home, {
    explainer: {
      cadence: settings.explainerCadence,
      backend: settings.explainerBackend,
      model: settings.explainerModel,
    },
  });
}

export function readDaemonJson(home: string): DaemonJson | undefined {
  const p = daemonPaths(home).daemonJson;
  if (!existsSync(p)) return undefined;
  try {
    return JSON.parse(readFileSync(p, 'utf8')) as DaemonJson;
  } catch {
    return undefined;
  }
}

/** Locates the built UI (packages/ui/dist) relative to this package, if present. */
/**
 * Where the built UI is, in both layouts this code runs in.
 *
 * Published, everything is one bundled script with `ui/` beside it. In the workspace the daemon
 * runs from its own `dist/` (or `src/`) and the UI is a sibling package. The bundle's own layout
 * is checked first: in a workspace *both* resolve, and if the sibling wins there the published
 * arrangement is never exercised until a user hits a 404 that no test would have caught.
 */
export function defaultUiDist(): string | undefined {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [
    join(here, 'ui'),
    join(here, '..', 'ui'),
    join(here, '..', '..', 'ui', 'dist'),
    join(here, '..', '..', '..', 'ui', 'dist'),
  ]) {
    if (existsSync(join(candidate, 'index.html'))) return candidate;
  }
  return undefined;
}

export async function startDaemon(overrides: StartDaemonOptions = {}): Promise<DaemonHandle> {
  const release = await waitForHistory(
    resolveDaemonConfig(overrides).home,
    overrides.historyWaitMs ?? 5_000,
  );
  try {
    const daemon = await startOnHistory(overrides);
    let ended: Promise<void> | undefined;
    return {
      ...daemon,
      stop: () => {
        ended ??= daemon.stop().finally(release);
        return ended;
      },
    };
  } catch (error) {
    release();
    throw error;
  }
}

async function startOnHistory(overrides: StartDaemonOptions): Promise<DaemonHandle> {
  const runtimeVersion = overrides.version ?? VERSION;
  const bootstrap = resolveDaemonConfig(overrides);
  const configBackend = createFileOperationalConfigBackend(bootstrap.home);
  if (overrides.setup) noteFirstStart(bootstrap.home);
  const launchOperations = configBackend.resolve({ migrate: true });
  const config = resolveDaemonConfig({
    ...overrides,
    home: bootstrap.home,
    historyDays: overrides.historyDays ?? launchOperations.values.history.days.value,
    gitEnrichment: overrides.gitEnrichment ?? launchOperations.values.git.enabled.value,
    providers: overrides.providers ?? launchOperations.values.providers.enabled.value,
  });
  const paths = daemonPaths(config.home);
  mkdirSync(config.home, { recursive: true, mode: 0o700 });
  mkdirSync(paths.spoolDir, { recursive: true, mode: 0o700 });
  mkdirSync(paths.hooksDir, { recursive: true, mode: 0o700 });
  // mkdir's mode applies only on creation. Repair permissive directories from older installs on
  // every start before any token, hook payload or session record is written beneath them.
  chmodSync(config.home, 0o700);
  chmodSync(paths.spoolDir, 0o700);
  chmodSync(paths.hooksDir, 0o700);
  const log = createLogger(config.logLevel, process.env.SALIDIUM_LOG_FILE ?? undefined);
  const alertSink =
    overrides.alertSink ??
    new NativeAlertSink({
      onError: (error) =>
        log.warn('native notification could not be delivered', { err: String(error) }),
    });
  const providerRegistry = new ProviderRegistry(
    overrides.providerDescriptors ?? BUILT_IN_PROVIDERS,
  );
  const adapters = providerRegistry.adaptersFor(config.providers);

  let storeProblem: string | undefined;
  const store = tellDamage((overrides.storeFactory ?? createSqliteStore)(paths.db), (damage) => {
    if (storeProblem) return;
    storeProblem = damage;
    log.warn('the store is damaged', { path: paths.db, err: damage });
  });
  let logRetryTimer: NodeJS.Timeout | undefined;
  let eraseRetryTimer: NodeJS.Timeout | undefined;
  /** At the start for a daemon that was killed, at the end for a question that was still open. */
  const removeAsked = () => {
    try {
      emptyAsked(config.home);
    } catch (err) {
      log.warn('a conversation written for another agent was not removed', { err: String(err) });
    }
  };
  removeAsked();
  try {
    const copies = removeStaleStoreCopies(paths.db);
    if (copies > 0)
      log.info('removed store copies left by an interrupted optimization', { copies });
  } catch (err) {
    log.warn('store copies left by an interrupted optimization were not removed', {
      err: String(err),
    });
  }
  const settleRetention = (): void => {
    const twoLimits = reconcileRetention(configBackend, store);
    if (twoLimits)
      log.warn('two retention limits were stored, the longer one is kept', {
        ...twoLimits,
        kept: store.retentionPolicy(),
        next: 'salidium retention',
      });
  };
  settleRetention();
  const operationalConfig = (): EffectiveOperationalConfig => {
    const effective = configBackend.resolve({
      migrate: true,
      retentionFallback: store.retentionPolicy(),
    });
    const restartRequired: string[] = [];
    if (effective.values.history.days.value !== config.historyDays)
      restartRequired.push('history.days');
    if (effective.values.git.enabled.value !== config.gitEnrichment)
      restartRequired.push('git.enabled');
    if (effective.values.providers.enabled.value.join('\0') !== config.providers.join('\0'))
      restartRequired.push('providers.enabled');
    return { ...effective, restartRequired };
  };
  /*
   * The stop is read once, here, and the environment is folded into it once, here. Everything
   * downstream is handed a single answer to "when does the explainer run", so there is no second
   * place that can decide differently, which is how the env escape and a stored preference would
   * otherwise drift apart.
   */
  const stored = readSettings(config.home, (reason) =>
    log.warn('settings invalid; optional explanations disabled', { reason }),
  );
  const activeExplainer = () =>
    explainedConfiguration(stored.explainerBackend, stored.explainerModel, process.env);
  const registry = new SessionRegistry(store, {
    explainerCadence: effectiveCadence(stored.explainerCadence),
    explainSince: new Date(overrides.now?.() ?? Date.now()).toISOString(),
    // The coordinator resolves this against the environment itself, so the stored choice, not a
    // default, decides the writer on every path that can generate an explanation.
    explainerChoice: () => ({ backend: stored.explainerBackend, model: stored.explainerModel }),
    ...(overrides.now ? { now: overrides.now } : {}),
  });
  const pages = new SessionPages(registry, overrides.now ? { now: overrides.now } : {});
  pages.follow();
  const words = new WordKeeper(registry);
  const askingEnds = new AbortController();
  /** Where another agent is started. */
  const computer = {
    userHome: config.userHome,
    home: config.home,
    environment: process.env,
    platform: process.platform,
    ...overrides.askAnother,
  };
  const barringMode = (): BarringMode | undefined => {
    if (effectiveCadence(stored.explainerCadence, computer.environment) === 'off')
      return 'no-calls';
    const writer = effectiveExplainerMode(stored.explainerBackend, computer.environment);
    return writer === 'ollama' ? 'local-only' : undefined;
  };
  const explainerSettings = (): ExplainerSettings => {
    const active = activeExplainer();
    const usage = registry.explainerUsage();
    // Spread rather than `usage: undefined`: the field is absent when nothing was observed, and an
    // explicit undefined would serialise the same but read as a value that happens to be missing.
    return {
      cadence: stored.explainerCadence,
      backend: stored.explainerBackend,
      model: stored.explainerModel,
      envOff: active.mode === 'off',
      backendLocked: active.backendLocked,
      modelLocked: active.modelLocked,
      activeBackend: active.mode === 'off' || active.mode === 'invalid' ? null : active.mode,
      activeModel: active.model ?? null,
      availableBackends: active.availableBackends,
      routes: active.routes,
      ...(active.ollama ? { ollama: active.ollama } : {}),
      usageStatus: store.usageBackfillProgress?.().complete === false ? 'preparing' : 'ready',
      ...(usage ? { usage } : {}),
    };
  };
  let saidUnwritable = false;
  registry.onPersistError = (sessionId, err) => {
    if (store.isRebuilding?.() && storeIsLocked(err)) {
      void store.whenWritable?.().then(() => registry.flush(sessionId));
      return;
    }
    log.warn('persist failed; will retry', { sessionId, err: String(err) });
    if (saidUnwritable || !writeFailure(err)) return;
    // Said now and not with the next sample, but not from inside the write that failed.
    saidUnwritable = true;
    setImmediate(() => refreshHealthSampling?.());
  };
  const emptyLog = () => {
    if (!store.truncateLog || store.truncateLog()) return;
    // A reader still needs the log. What was removed must not stay in it, so this is asked again.
    logRetryTimer ??= setInterval(() => {
      if (!store.truncateLog?.()) return;
      clearInterval(logRetryTimer);
      logRetryTimer = undefined;
    }, 2_000);
    logRetryTimer.unref();
  };
  /** Whether nothing of a forgotten session is left in the store. Otherwise it is tried again. */
  const eraseForgotten = async (): Promise<boolean> => {
    try {
      if (!(await registry.eraseForgotten())) return false;
      emptyLog();
      return true;
    } catch (err) {
      log.warn('erasing forgotten sessions stopped; it goes on later', { err: String(err) });
      eraseRetryTimer ??= setTimeout(() => {
        eraseRetryTimer = undefined;
        void eraseForgotten();
      }, 30_000);
      eraseRetryTimer.unref();
      return false;
    }
  };
  /** Rests as long as it works, because nobody waits for it. */
  const tidyStore = async (): Promise<void> => {
    for (let full = false; ; ) {
      const pauseMs = full ? FULL_DISK_POLL_MS : backgroundWorkIsPaused() ? 1_000 : 40;
      await new Promise<void>((resolve) => setTimeout(resolve, pauseMs).unref());
      if (stopped) return;
      try {
        if (!backgroundWorkIsPaused() && registry.tidy(40)) return;
        full = false;
      } catch (err) {
        full = diskIsFull(err);
        if (full) continue;
        log.warn('tidying the store stopped; it goes on at the next start', { err: String(err) });
        return;
      }
    }
  };
  let lastRecordedAt = Date.now();
  registry.subscribeAll(() => {
    lastRecordedAt = Date.now();
  });
  registry.onRemoved = (removed) => {
    const erased = eraseOutsideStore(config.home, removed);
    for (const problem of erased.problems)
      log.warn('something about forgotten sessions could not be removed', { what: problem });
    void eraseForgotten();
    return erased.problems;
  };
  registry.onForgottenActivity = (sessionId, since) => {
    if (store.sessionTombstone(sessionId)?.helper) return;
    log.warn('a forgotten session is in use again; its new work is not recorded', { sessionId });
    try {
      recordCollectionGap(join(config.home, COLLECTION_GAP_LEDGER_FILE), {
        reason: FORGOTTEN_SESSION,
        provider: parseSessionId(sessionId)?.provider ?? null,
        // One gap stands for every session that was forgotten at that moment.
        event: 'New work in sessions you forgot has not been recorded since you forgot them',
        pressure: null,
        firstDroppedAt: since,
        exactCount: null,
      });
      refreshGaps();
    } catch (err) {
      log.warn('activity in a forgotten session was not recorded as a gap', { err: String(err) });
    }
  };
  const tailer = new TranscriptTailer({
    adapters,
    registry,
    store,
    log,
    storeProviders: providerRegistry
      .list()
      .filter((descriptor) => descriptor.storeSource)
      .map((descriptor) => descriptor.adapter.id),
  });
  const storeTailer = new StoreTailer({
    providers: config.providers.flatMap((id) => {
      const source = providerRegistry.get(id)?.storeSource;
      return source ? [{ id, source }] : [];
    }),
    registry,
    store,
    log,
  });
  registry.hasReadDatabase = (path) => storeTailer.hasRead(path);
  let collectionPaused = existsSync(paths.pauseFile);
  const gapFiles = [
    COLLECTION_GAP_LEDGER_FILE,
    HOOK_SHED_FIRST_FILE,
    HOOK_SHED_SECOND_FILE,
    HOOK_SHED_RETAIN_FILE,
    HOOK_BREAKER_FILE,
  ];
  const gapFilesStamp = () =>
    gapFiles
      .map((file) => {
        const st = statSync(join(config.home, file), { throwIfNoEntry: false });
        return st ? `${file}:${st.mtimeMs}:${st.size}` : `${file}:-`;
      })
      .join('|');
  let lastGapStamp = '';
  const refreshGaps = () => {
    lastGapStamp = gapFilesStamp();
    registry.recordingGaps = readRecordingGaps(config.home);
    pages.askAgain();
  };
  const refreshGapsIfChanged = () => {
    if (gapFilesStamp() !== lastGapStamp) refreshGaps();
  };
  const knowPauses = () => {
    registry.setPauses(readPausedIntervals(config.home), pausedSince(config.home));
    refreshGaps();
  };
  knowPauses();
  if (collectionPaused) {
    tailer.pause();
    storeTailer.pause();
  }
  const hooks = new HookIngress({
    adapters,
    registry,
    tailer,
    spoolDir: paths.spoolDir,
    breakerFile: paths.breakerFile,
    collectionEnabled: () => !collectionPaused,
    onGap: refreshGaps,
    userHome: config.userHome,
    log,
  });
  const git = new GitSnapshotEnricher(registry, log);
  // A pause of the collection holds only what is recorded. This work reads and writes the store.
  const backgroundWorkIsPaused = () =>
    maintenanceRuns(config.home) || store.isRebuilding?.() === true;
  // After a reducer upgrade, stored sessions are re-derived in the background rather than on
  // first open.
  // What agents did since the last start is read before both. Each file that is looked at then would
  // wait for one slice of them, which with a large history and many transcripts is minutes.
  let startIsRead = store.sessionToClean?.('') === undefined;
  const updateHasToWait = () => !startIsRead || backgroundWorkIsPaused();
  const historyWarmup = new HistoryWarmup({
    store,
    log,
    isLive: (sessionId) => registry.peek(sessionId) !== undefined,
    row: {
      make: (state) => pages.renewRow(state),
      makeLive: (sessionId) => pages.renewRowLater(sessionId),
    },
    words: {
      make: (state) => void words.write(state),
      makeLive: (sessionId) => words.writeLater(sessionId),
      dropOther: () => words.dropOther(),
    },
    onUnreadable: (sessionId) => registry.setUnreadable(sessionId),
    isPaused: updateHasToWait,
    isClosed: backgroundWorkIsPaused,
  });
  if (overrides.historyWarmup !== false) {
    historyWarmup.count();
    registry.bringUp = (sessionId) => historyWarmup.bringUp(sessionId);
  }
  /** The list says something about the work of the last days before the long work begins. */
  let recentIsRenewed = false;
  // Comes before the rest of the replay above, which would otherwise derive every changed session twice.
  const historyCleaning = new HistoryCleaning({
    store,
    log,
    isPaused: () => !recentIsRenewed || updateHasToWait() || historyWarmup.isAsked(),
    ...(historyWarmup.progress() ? { renewalTo: REDUCER_VERSION } : {}),
    release: (sessionId) => {
      historyWarmup.outdate(sessionId);
      return registry.release(sessionId);
    },
    isQuiet: () => Date.now() - lastRecordedAt > QUIET_BEFORE_REBUILD_MS,
    onChanged: (sessionId) => {
      try {
        eraseExplorerRecord(config.home, sessionId);
      } catch (err) {
        log.warn('the Explorer record of a cleaned session was not removed', {
          sessionId,
          err: String(err),
        });
      }
    },
    onCleaned: (sessionId) => {
      try {
        // An open page asks again, and gets the cleaned texts.
        registry.announce(sessionId);
      } catch (err) {
        log.warn('an open page was not told that its session is cleaned', {
          sessionId,
          err: String(err),
        });
      }
    },
  });
  /** An update that goes over the sessions twice is half done after the first time. */
  const historyUpdate = (): HistoryUpdate | null => {
    const cleaning = historyCleaning.progress();
    const renewal = historyWarmup.progress();
    const total = renewal?.total ?? cleaning?.total;
    if (!total) return null;
    const checked = cleaning ? (total * cleaning.checked) / cleaning.total : total;
    const isSecondOfTwo = () => store.historyCleaning?.()?.renewalTo === REDUCER_VERSION;
    const isDone = !renewal
      ? checked
      : cleaning || isSecondOfTwo()
        ? (checked + renewal.updated) / 2
        : renewal.updated;
    const waits =
      maintenanceRuns(config.home) ||
      cleaning?.diskIsFull ||
      // While the store is written anew, the update is at work and only its other half waits.
      (startIsRead && renewal?.state === 'paused' && !store.isRebuilding?.());
    return {
      state: waits ? 'paused' : 'running',
      sessionsUpdated: Math.floor(isDone),
      sessionsTotal: total,
      reducerVersion: REDUCER_VERSION,
    };
  };
  const locations = new FileLocationEnricher(registry, log);
  const sharedFolders = new SharedFolderEnricher(registry, log);
  const token = randomBytes(32).toString('hex');
  const forgetToken = redactAlways(token, 'SALIDIUM_TOKEN');
  const startedAt = new Date().toISOString();

  const descriptorsById = new Map(
    providerRegistry.list().map((descriptor) => [descriptor.adapter.id, descriptor] as const),
  );
  const hookInspections = (): HookConfigurationInspection[] =>
    adapters.flatMap((adapter) =>
      adapter.id === 'claude-code' || adapter.id === 'codex'
        ? [inspectBuiltInHooks(adapter.id, config.userHome, config.home)]
        : [],
    );
  const info = (): DaemonInfo => ({
    name: 'salidium',
    version: runtimeVersion,
    pid: process.pid,
    startedAt,
    home: config.home,
    providers: adapters.map((a) => {
      const inspection =
        a.id === 'claude-code' || a.id === 'codex'
          ? inspectBuiltInHooks(a.id, config.userHome, config.home)
          : undefined;
      return {
        id: a.id,
        displayName: descriptorsById.get(a.id)?.displayName ?? a.id,
        hooksInstalled: inspection?.status === 'configured',
        ...(inspection ? { hookStatus: inspection.status } : {}),
        hookTrust: a.id === 'codex' ? 'unknown' : 'not-applicable',
        sourcesWatched: tailer.countForProvider(a.id) + storeTailer.countForProvider(a.id),
      };
    }),
  });

  const collectionStatus = (): CollectionStatus => {
    const latest = registry.listSessions()[0];
    const inspections = hookInspections();
    const status = observeCollectionStatus({
      home: config.home,
      retention: retentionInForce(configBackend, store),
      lastIngestAt: latest?.lastEventAt ?? latest?.startedAt,
      daemonReachable: true,
      anyHooksConfigured: inspections.some((inspection) => inspection.status !== 'not-configured'),
    });
    return tailer.unwatched ? { ...status, unwatched: tailer.unwatched } : status;
  };
  const collectAgain = () => {
    knowPauses();
    collectionPaused = false;
    tailer.resume();
    storeTailer.resume();
    hooks.drainSpool();
  };
  const setCollectionPaused = (reason: PauseReason = 'manual'): CollectionStatus => {
    pauseCollection(config.home, reason);
    collectionPaused = true;
    tailer.pause();
    storeTailer.pause();
    knowPauses();
    return collectionStatus();
  };
  const setCollectionActive = (): CollectionStatus => {
    resumeCollection(config.home);
    collectAgain();
    return collectionStatus();
  };

  /** Why the last health sample was not stored, which shows it also while no agent works. */
  let sampleFailure: WriteFailure | undefined;
  const storeWriteFailure = () => registry.writeFailure() ?? sampleFailure;
  const storeLayout = inspectStoreLayout(paths.db);
  const operationsSnapshot = (): OperationsHealthSnapshot => {
    const effective = operationalConfig();
    const now = new Date();
    const queue = inspectQueue(config.home, { entryLimit: 1, now });
    const cutoff = new Date(
      now.getTime() - effective.values.health.historyMinutes.value * 60_000,
    ).toISOString();
    const sampleLimit = Math.min(
      Math.ceil(
        (effective.values.health.historyMinutes.value * 60) /
          effective.values.health.sampleIntervalSeconds.value,
      ) + 1,
      17_280,
    );
    const daemonInfo = info();
    const latest = registry.listSessions()[0];
    const collection = observeCollectionStatus({
      home: config.home,
      retention: retentionInForce(configBackend, store),
      lastIngestAt: latest?.lastEventAt ?? latest?.startedAt,
      daemonReachable: true,
      anyHooksConfigured: daemonInfo.providers.some(
        (provider) => provider.hookStatus && provider.hookStatus !== 'not-configured',
      ),
      queue: {
        files: queue.totalFiles ?? 0,
        bytes: queue.totalBytes ?? 0,
        oldestAt: oldestWaitingAt(queue),
      },
      now,
    });
    return createHealthSnapshot({
      home: config.home,
      queue,
      collection,
      daemon: {
        state: 'running',
        pid: process.pid,
        startedAt,
        version: runtimeVersion,
      },
      hooks: daemonInfo.providers.map((provider) => ({
        id: provider.id,
        name: provider.displayName ?? provider.id,
        detected: true,
        configuration: provider.hookStatus ?? 'unavailable',
        trust: provider.hookTrust ?? 'unknown',
      })),
      maintenance: readMaintenanceState(config.home, now),
      historyUpdate: historyUpdate(),
      config: effective,
      history: store.healthSamples(cutoff, sampleLimit),
      schemaVersion: storeLayout.schemaVersion,
      layoutVersion: storeLayout.layoutVersion,
      ...(storeProblem ? { storeProblem } : {}),
      storeRefusesWrites: storeWriteFailure() !== undefined,
      now,
    });
  };
  let refreshHealthSampling: (() => void) | undefined;
  let saidShortOfRoom = false;
  const operationsOverview = (): OperationsOverview => {
    // The alerts are judged with each sample. A disk that filled up since then is said now, too.
    if (saidShortOfRoom !== (shortOfRoom(config.home) !== undefined)) refreshHealthSampling?.();
    return {
      contractVersion: 1,
      config: operationalConfig(),
      health: operationsSnapshot(),
      alerts: readLocalAlerts(config.home),
    };
  };
  const applyOperationalConfig = (): EffectiveOperationalConfig => {
    // Before the limit: should the file change in between, the next cleanup compares the two again.
    const stamp = configurationStamp(configBackend.read().stored);
    const effective = operationalConfig();
    store.agreeRetentionPolicy(effective.values.retention.days.value, stamp);
    const nextSettings = readSettings(config.home);
    Object.assign(stored, nextSettings);
    if (barringMode()) pages.another?.stop();
    registry.setExplainerCadence(effectiveCadence(stored.explainerCadence));
    pages.askAgain();
    // A timer already waiting on the old cadence cannot observe a shorter live interval until it
    // fires. Replace it after every successful config write and evaluate once now so newly lowered
    // alert thresholds are effective in this response cycle rather than one old interval later.
    refreshHealthSampling?.();
    return effective;
  };

  /*
   * The last measurement of what the store is made of, and the worker computing the next one.
   *
   * Held in memory rather than written to disk: it is a description of the file as it was at one
   * moment, it costs ten seconds rather than an hour to produce again, and a stale one restored
   * across a restart would be the same mistake the menu bar made with its maintenance record.
   */
  let composition: StorageComposition = {
    contractVersion: OPERATIONS_CONTRACT_VERSION,
    state: 'absent',
    computedAt: null,
    elapsedMs: null,
    fileBytes: null,
    sessions: null,
    parts: [],
    projects: [],
    projectsOmitted: 0,
    failure: null,
  };
  let compositionWorker: Worker | undefined;
  const analyzeStorage = (): StorageComposition => {
    if (compositionWorker) return composition;
    /*
     * Prefer the worker that belongs to this package, and fall back to the CLI's private
     * subcommand when it is not on disk.
     *
     * Its absence is precisely the packaged case: the published CLI is one bundled file, so a
     * sibling module cannot be there and the only entry point that exists is the CLI itself. Its
     * presence is the embedded case, where `process.argv[1]` is whatever started the host process
     * and spawning that would run the host's own entry point again. The end-to-end fixture calls
     * `startDaemon` in the Playwright worker, which is exactly that, and it reported "the
     * measurement produced no result" until this looked for its own worker first.
     */
    const sibling = new URL('./storage/compositionWorker.js', import.meta.url);
    const worker = existsSync(fileURLToPath(sibling))
      ? new Worker(sibling, { workerData: paths.db })
      : (() => {
          const runtime = process.argv[1];
          if (!runtime) return undefined;
          return new Worker(resolve(runtime), {
            argv: ['__storage-composition', paths.db],
          });
        })();
    if (!worker) {
      composition = {
        ...composition,
        state: 'failed',
        failure: 'Salidium could not locate a runtime to measure the store with.',
      };
      return composition;
    }
    compositionWorker = worker;
    worker.unref();
    composition = { ...composition, state: 'running', failure: null };
    worker.once('message', (message: StorageComposition) => {
      if (compositionWorker !== worker) return;
      composition = message;
    });
    worker.once('error', (error) => {
      if (compositionWorker !== worker) return;
      log.warn('storage composition worker failed', { err: String(error) });
      composition = { ...composition, state: 'failed', failure: String(error).slice(0, 500) };
    });
    worker.once('exit', (code) => {
      if (compositionWorker !== worker) return;
      compositionWorker = undefined;
      // A nonzero exit with no message is the only way this ends without either branch above.
      if (code !== 0 && composition.state === 'running')
        composition = {
          ...composition,
          state: 'failed',
          failure: `The measurement stopped with status ${code}.`,
        };
      else if (composition.state === 'running')
        composition = {
          ...composition,
          state: 'failed',
          failure: 'The measurement produced no result.',
        };
    });
    return composition;
  };

  let port = config.port;
  const instanceId = randomBytes(16).toString('hex');
  let experimental: ExperimentalContractEntry[] | undefined;
  const discovery = () => {
    experimental ??= experimentalContracts(
      () => {
        // The project map's routes are always mounted, so its entry is always listed; which
        // repositories it may read is `/project-map/v0/repositories`, empty until one is opted in.
        const supplied = overrides.experimentalContracts?.({ port }) ?? [];
        return Array.isArray(supplied) ? [projectMapContractEntry(port), ...supplied] : supplied;
      },
      port,
      (reason) => log.warn(reason),
    );
    return consumerDiscovery({
      port,
      providers: config.providers,
      experimental,
      pid: process.pid,
      instanceId,
      startedAt,
      version: runtimeVersion,
      now: (overrides.now ?? Date.now)(),
    });
  };
  const consumerCredentials = new ConsumerCredentialVerifier(config.home, (reason) =>
    log.warn(reason),
  );
  const companionAuth = new CompanionCredentialVerifier(config.home, (reason) => log.warn(reason));
  const companionConfig = companionConfigReader(config.home);
  const recentChecks = new RecentChecks({ registry, store, log, isPaused: backgroundWorkIsPaused });
  const triadBridge = new TriadBridge({
    userHome: config.userHome,
    recordedChecks: () => recentChecks.counts(),
  });
  const consumer = createConsumerRoutes({
    registry,
    credentials: consumerCredentials,
    discovery,
    ...(overrides.now ? { now: overrides.now } : {}),
    log,
  });
  // Experimental: maps are built only when a request asks, and only for opted-in repositories.
  const maps = new DaemonProjectMapService({
    home: config.home,
    log,
    ...(overrides.now ? { now: overrides.now } : {}),
  });
  // One links handler for both routes, so the interface and consumers get the same document
  // under the same opt-in, cache, build queue and rate limit.
  const sessionLinks = createSessionLinks({
    registry,
    // Links never serves a session the consumer contract leaves out.
    represents: (summary) => consumer.represents(summary),
    log,
    ...(overrides.now ? { now: overrides.now } : {}),
  }).handler({ maps });
  const projectMap = createProjectMapRoutes({
    maps,
    credentials: consumerCredentials,
    sessionLinks,
    ...(overrides.now ? { now: overrides.now } : {}),
    log,
  });
  const explorer = createExplorerRoutes({
    home: config.home,
    store,
    catalogHome: config.userHome,
  });
  const scopedExplorer: typeof explorer = {
    ...explorer,
    getCachedSessionStructuralSummary: (sessionId) => {
      const session = store.getSession(sessionId);
      return structuralFindingsAllowed(config.home, session?.repoRoot ?? session?.cwd)
        ? explorer.getCachedSessionStructuralSummary(sessionId)
        : undefined;
    },
  };
  const serverDeps: HttpServerDeps = {
    setup: {
      isPending: () => setupIsPending(config.home),
      choices: () => ({
        agents: agentsThatReport(hookInspections(), config.userHome),
        login: overrides.setup?.login?.state() ?? { state: 'unavailable', lacks: null },
      }),
      pace: async () => {
        const reading = !initialBackfillComplete;
        return { reading, bytesPerDay: reading ? null : await bytesPerDay(store) };
      },
      finish: () => finishSetup(config.home),
      setLoginStart: async (on) => {
        const login = overrides.setup?.login;
        if (!login) throw new Error('this copy of Salidium cannot start at login');
        await login.set(on);
        return login.state();
      },
    },
    pages,
    companionAuth,
    triadBridge,
    storeRecords: {
      isStoreProvider: (provider) =>
        providerRegistry
          .list()
          .some((descriptor) => descriptor.adapter.id === provider && descriptor.storeSource),
      read: (provider, ref) => storeTailer.readRawRecord(provider, ref),
    },
    sessionLinks,
    registry,
    hooks,
    token,
    port: () => port,
    uiDist: config.uiDist ?? defaultUiDist(),
    eventsInRecord: (event, line) => {
      const ref = event.source.ref;
      const adapter = adapters.find((candidate) => candidate.id === event.source.provider);
      if (!adapter || !ref?.path) return [];
      try {
        return adapter
          .createRecordParser({
            sessionId: event.sessionId,
            providerSessionId: parseSessionId(event.sessionId)?.providerSessionId ?? '',
            agentId: event.agentId,
            path: ref.path,
            observedAt: event.ts,
          })
          .parseRecord(line, ref.line ?? 0);
      } catch {
        return [];
      }
    },
    info,
    collection: {
      status: collectionStatus,
      set: (request) =>
        request.action === 'pause'
          ? setCollectionPaused(request.reason ?? 'manual')
          : setCollectionActive(),
      connect: (provider) => {
        if (provider !== 'claude-code' && provider !== 'codex') return undefined;
        if (process.platform === 'win32') {
          throw new Error(
            'native Windows uses transcript history only; POSIX live hooks were not installed',
          );
        }
        const inspected = inspectBuiltInHooks(provider, config.userHome, config.home);
        if (inspected.status === 'invalid') {
          throw new Error(inspected.issue ?? `${inspected.settingsPath} is invalid`);
        }
        writeRelayScript(paths.hooksDir, config.home);
        connectBuiltInHooks(provider, config.userHome, config.home);
        return collectionStatus();
      },
      disconnect: (provider) => {
        if (provider !== 'claude-code' && provider !== 'codex') return undefined;
        disconnectBuiltInHooks(provider, config.userHome);
        return collectionStatus();
      },
    },
    operations: {
      overview: operationsOverview,
      setConfig: (patch: OperationalConfigPatch, expectedRevision: number | undefined) => {
        // First, or the change would confirm a limit that somebody else put into the file.
        settleRetention();
        configBackend.update(patch, { expectedRevision });
        return applyOperationalConfig();
      },
      resetConfig: (key: string | undefined, expectedRevision: number | undefined) => {
        const validatedKey =
          key === undefined
            ? undefined
            : isOperationalConfigKey(key)
              ? key
              : (() => {
                  throw new Error(`unknown configuration key: ${key}`);
                })();
        settleRetention();
        configBackend.reset(validatedKey, { expectedRevision });
        resetRetentionCopy(store, validatedKey);
        return applyOperationalConfig();
      },
      inspectQueue: (limit: number) => {
        return inspectQueue(config.home, { entryLimit: limit });
      },
      drainQueue: () => {
        const drained = runQueueDrainMaintenance(config.home, () => hooks.drainSpool());
        // Whoever sees an empty queue stops the daemon next, and that would take until this is done.
        const after = store.isRebuilding?.()
          ? { ...drained.after, totalFiles: null }
          : drained.after;
        return { ...drained, after };
      },
      acknowledgeAlert: (id: string) => acknowledgeLocalAlert(config.home, id),
      storageComposition: () => composition,
      analyzeStorage,
      previewStorageDeletion: (scope) => registry.previewDeletion(scope),
      deleteStorage: async (scope, expectedSessions) => {
        await registry.whenWritable();
        let updatedRetention:
          | {
              priorFileWarning: boolean;
              priorFileExisted: boolean;
              priorRevision: number;
              priorRecoveredFromPrevious: boolean;
              priorRetention: RetentionDays | undefined;
              priorFileStamp: string | undefined;
              priorStorePolicy: RetentionDays;
              priorStoreStamp: string | undefined;
              priorAgreement: 'agreed' | 'changed' | 'unset';
              writtenStamp: string;
            }
          | undefined;
        const rollbackRetention = (prior: NonNullable<typeof updatedRetention>) => {
          let restored: StoredOperationalConfig | undefined;
          try {
            if (!prior.priorFileWarning) {
              if (prior.priorRetention === undefined) {
                if (
                  !prior.priorFileExisted &&
                  prior.priorRevision === 0 &&
                  !prior.priorRecoveredFromPrevious
                ) {
                  const configPath = operationalConfigPaths(config.home).current;
                  if (
                    existsSync(configPath) &&
                    configurationStamp(configBackend.read().stored) === prior.writtenStamp
                  ) {
                    unlinkSync(configPath);
                  }
                } else {
                  restored = configBackend.reset('retention.days');
                }
              } else {
                restored = configBackend.update({ retention: { days: prior.priorRetention } });
              }
            }
          } catch (err) {
            log.warn('retention config rollback failed after aborted deletion', {
              err: String(err),
            });
          }
          try {
            if (prior.priorAgreement === 'agreed') {
              const restoredRetention =
                restored?.settings.retention?.days ?? DEFAULT_OPERATIONAL_CONFIG.retention.days;
              const stamp =
                restored !== undefined &&
                restoredRetention === prior.priorStorePolicy &&
                prior.priorStoreStamp !== undefined &&
                prior.priorStoreStamp === prior.priorFileStamp
                  ? configurationStamp(restored)
                  : prior.priorStoreStamp;
              store.agreeRetentionPolicy(prior.priorStorePolicy, stamp);
            } else {
              store.setRetentionPolicy(prior.priorStorePolicy);
            }
          } catch (err) {
            log.warn('retention store rollback failed after aborted deletion', {
              err: String(err),
            });
          }
        };
        if (scope.kind === 'retention') {
          settleRetention();
          const preview = registry.previewDeletion(scope);
          if (expectedSessions !== undefined && preview.sessions !== expectedSessions) {
            return { status: 'conflict', current: preview };
          }
          if (preview.sessions > 0 && store.usageBackfillProgress?.().complete === false) {
            throw new Error(
              'historical usage preparation must finish before retention can delete data',
            );
          }
          const priorFile = configBackend.read();
          const priorRetention = priorFile.stored.settings.retention?.days;
          const priorFileStamp = priorFile.warning
            ? undefined
            : configurationStamp(priorFile.stored);
          const priorStorePolicy = store.retentionPolicy();
          const priorStoreStamp = store.retentionStamp();
          const priorAgreement = store.retentionAgreement();
          const priorFileExisted = existsSync(operationalConfigPaths(config.home).current);
          const written = configBackend.update({ retention: { days: scope.days } });
          const writtenStamp = configurationStamp(written);
          updatedRetention = {
            priorFileWarning: Boolean(priorFile.warning),
            priorFileExisted,
            priorRevision: priorFile.stored.revision,
            priorRecoveredFromPrevious: priorFile.recoveredFromPrevious,
            priorRetention,
            priorFileStamp,
            priorStorePolicy,
            priorStoreStamp,
            priorAgreement,
            writtenStamp,
          };
          try {
            store.agreeRetentionPolicy(scope.days, writtenStamp);
          } catch (error) {
            rollbackRetention(updatedRetention);
            throw error;
          }
        }
        const ofCode = scope.kind === 'all' || scope.kind === 'project';
        if (ofCode && expectedSessions !== undefined) {
          const current = registry.previewDeletion(scope);
          if (current.sessions !== expectedSessions) return { status: 'conflict', current };
        }
        if (ofCode) await explorer.settle();
        const first = eraseCodeCopies(config.home, scope);
        if (ofCode) explorer.dropAll();
        let committed = false;
        let outcome: AppliedStorageDeletion;
        try {
          outcome = registry.deleteSessions(scope, expectedSessions, new Date(), () => {
            committed = true;
          });
        } catch (error) {
          if (updatedRetention && !committed) rollbackRetention(updatedRetention);
          throw stoppedAfterCopies(error, first);
        }
        if (outcome.status !== 'deleted') {
          if (updatedRetention) rollbackRetention(updatedRetention);
          return outcome;
        }
        if (scope.kind === 'retention') {
          try {
            applyOperationalConfig();
          } catch (err) {
            log.warn('operational config could not be refreshed after retention deletion', {
              err: String(err),
            });
          }
        }
        // Once more for what was read in the meantime.
        if (ofCode) await explorer.settle();
        const copies = eraseCopies(config.home, scope, config.userHome);
        // What the Explorer holds open goes too. It opens again what is still in its list.
        if (ofCode) explorer.dropAll();
        outcome = { ...outcome, result: withCopies(withCopies(outcome.result, first), copies) };
        const measureAgain = compositionWorker !== undefined || composition.state === 'ready';
        // Its long read would keep the write log from being used again while the rest is erased.
        const measuring = compositionWorker;
        compositionWorker = undefined;
        await measuring?.terminate();
        const erased = await eraseForgotten();
        if (stopped) return outcome;
        if (measureAgain) analyzeStorage();
        refreshHealthSampling?.();
        if (erased) return outcome;
        const leftBehind = [...(outcome.result.leftBehind ?? []), REST_IS_ERASED_LATER];
        return { ...outcome, result: { ...outcome.result, leftBehind } };
      },
      compactStorage: async () => {
        if (store.usageBackfillProgress?.().complete === false) {
          throw new Error('historical usage preparation must finish before compacting the store');
        }
        await eraseForgotten();
        const shortage = existsSync(paths.db) ? compactionShortage(paths.db) : undefined;
        if (shortage) throw new Error(shortage);
        const wasMeasuring = composition.state === 'ready' || composition.state === 'running';
        if (compositionWorker) {
          const running = compositionWorker;
          compositionWorker = undefined;
          await running.terminate();
        }
        try {
          if (usageBackfillRetryTimer) {
            clearTimeout(usageBackfillRetryTimer);
            usageBackfillRetryTimer = undefined;
          }
          if (usageBackfillWorker) {
            const running = usageBackfillWorker;
            usageBackfillWorker = undefined;
            await running.terminate();
          }
          await registry.whenWritable();
          registry.flushAll();
          let beforeBytes = 0;
          let afterBytes = 0;
          const measure = () => {
            let total = 0;
            for (const file of [paths.db, `${paths.db}-wal`]) {
              try {
                total += statSync(file).size;
              } catch {
                /* absent */
              }
            }
            return total;
          };
          const measuredBefore = measure();
          beforeBytes = measuredBefore;
          runRetentionCompactionMaintenance(config.home, () => {
            const res = store.compact();
            if (res) {
              beforeBytes = Math.max(measuredBefore, res.beforeBytes);
              afterBytes = res.afterBytes;
            }
          });
          if (afterBytes === 0) afterBytes = measure();
          return {
            contractVersion: OPERATIONS_CONTRACT_VERSION,
            beforeBytes,
            afterBytes,
          };
        } finally {
          if (!stopped && wasMeasuring) analyzeStorage();
          else if (stopped && composition.state === 'running')
            composition = { ...composition, state: 'absent', failure: null };
          refreshHealthSampling?.();
        }
      },
    },
    projectMapRepositories: {
      allow: async (target) => {
        const root = await mainRootOf(resolve(target));
        if (!root) {
          throw new Error(`${target} is not inside a Git repository Salidium can read`);
        }
        const { gitDir } = await locateObjectStore(root);
        const allowed = allowRepository(config.home, root, gitDir);
        return {
          root: allowed.repository.root,
          allowedAt: allowed.repository.allowedAt,
          added: allowed.added,
        };
      },
      revoke: async (target) => {
        const repositories = listOptedInRepositories(config.home);
        const absolute = resolve(target);
        const root = repositories.some((r) => r.root === absolute)
          ? absolute
          : await mainRootOf(absolute);
        const record = repositories.find((r) => r.root === root);
        if (!root || !record || !revokeRepository(config.home, root)) return false;
        new ProjectMapCache(config.home).forget(record);
        return true;
      },
    },
    settings: {
      explainer: explainerSettings,
      ollamaModels: async (): Promise<OllamaModels> => {
        // Ollama is asked only while it is the writer in force, not whenever the route is called.
        if (activeExplainer().mode !== 'ollama')
          return {
            state: 'refused',
            endpoint: null,
            models: [],
            reason: 'The local model route is not selected.',
          };
        const list = await listOllamaModels(process.env);
        return list.state === 'ready'
          ? { state: 'ready', endpoint: list.endpoint, models: list.models, reason: null }
          : list.state === 'unreachable'
            ? { state: 'unreachable', endpoint: list.endpoint, models: [], reason: list.reason }
            : { state: 'refused', endpoint: null, models: [], reason: list.reason };
      },
      setExplainerSettings: (change: ExplainerSettingsRequest) => {
        // Persist a candidate before it becomes live. A failed disk write must not leave this
        // process using settings the API reported as rejected.
        const candidate = {
          ...stored,
          ...(change.cadence !== undefined ? { explainerCadence: change.cadence } : {}),
          ...(change.backend !== undefined ? { explainerBackend: change.backend } : {}),
          // A model name belongs to the writer it was chosen for. Switching writer without naming
          // a model clears it, as the interface does, so a local Ollama model name is never handed
          // to a hosted CLI, and a CLI model id is never sent to Ollama.
          ...(change.backend !== undefined &&
          change.backend !== stored.explainerBackend &&
          change.model === undefined
            ? { explainerModel: null }
            : {}),
          ...(change.model !== undefined ? { explainerModel: change.model } : {}),
        };
        writeSettings(config.home, candidate);
        Object.assign(stored, candidate);
        if (barringMode()) pages.another?.stop();
        // The environment still outranks the choice; it is the choice that was stored, not the
        // effect. A reader who unsets the variable and restarts gets the stop they picked.
        registry.setExplainerCadence(effectiveCadence(stored.explainerCadence));
        pages.askAgain();
        const active = activeExplainer();
        log.info('explainer settings set', {
          cadence: stored.explainerCadence,
          backend: stored.explainerBackend,
          model: stored.explainerModel ?? 'default',
          inForceCadence: effectiveCadence(stored.explainerCadence),
          inForceBackend: active.mode,
        });
        return explainerSettings();
      },
      personalization: () => savedTerms(config.home),
      deletePersonalization: () => deleteTerms(config.home),
    },
    explorer: scopedExplorer,
    log,
  };
  const records = new RawRecords(serverDeps);
  if (ASKS_ANOTHER_AGENT || overrides.askAnother)
    pages.another = connectAnotherAgent({
      registry,
      pages,
      store,
      computer,
      mode: barringMode,
      recordOf: (event) => records.recordOf(event),
      ending: askingEnds.signal,
      warn: (what) => log.warn(what),
    });
  const companion = createCompanionListener({
    config: companionConfig,
    defaultPort: () => (config.port === 0 ? 0 : port + 1),
    createServer: ({ tls, port: companionPort }) =>
      createHttpServer({
        ...serverDeps,
        port: companionPort,
        companion: { config: companionConfig, ...(tls ? { tls } : {}) },
      }),
    log,
  });
  // The consumer contract and the project map are for tools on this machine, so only its own
  // listener carries them.
  const server = createHttpServer({
    ...serverDeps,
    consumer,
    projectMap,
    companionControl: { status: companion.status, apply: companion.apply },
  });
  let stopped = false;
  let retentionTimer: NodeJS.Timeout | undefined;
  let usageBackfillWorker: Worker | undefined;
  let usageBackfillRetryTimer: NodeJS.Timeout | undefined;
  let healthTimer: NodeJS.Timeout | undefined;
  let collectionControlTimer: NodeJS.Timeout | undefined;
  let readUntilTimer: NodeJS.Timeout | undefined;
  let updateWaitTimer: NodeJS.Timeout | undefined;
  let initialBackfillComplete = false;
  /** Everything up to now was read, except what a person's own pause leaves out for good. */
  const noteRead = () => {
    // A folder that was deleted while the daemon ran stays deleted.
    if (stopped || !initialBackfillComplete || !existsSync(config.home)) return;
    if (existsSync(join(config.home, HOOK_PAUSE_FILE)))
      if (readCollectionPause(config.home)?.reason !== 'manual') return;
    try {
      noteReadUntil(config.home);
    } catch (err) {
      log.warn('the time of the last read could not be saved', { err: String(err) });
    }
  };
  const end = async () => {
    noteRead();
    stopped = true;
    askingEnds.abort();
    if (retentionTimer) clearInterval(retentionTimer);
    if (usageBackfillRetryTimer) clearTimeout(usageBackfillRetryTimer);
    if (usageBackfillWorker) void usageBackfillWorker.terminate();
    if (compositionWorker) void compositionWorker.terminate();
    if (healthTimer) clearTimeout(healthTimer);
    if (collectionControlTimer) clearInterval(collectionControlTimer);
    if (readUntilTimer) clearInterval(readUntilTimer);
    tailer.stop();
    storeTailer.stop();
    hooks.stop();
    git.stop();
    locations.stop();
    sharedFolders.stop();
    if (logRetryTimer) clearInterval(logRetryTimer);
    if (eraseRetryTimer) clearTimeout(eraseRetryTimer);
    if (updateWaitTimer) clearTimeout(updateWaitTimer);
    await historyCleaning.stop();
    await historyWarmup.stop();
    await companion.close();
    // Tell open consumer feeds why they are ending before the connections are cut below.
    consumer.close();
    explorer.close();
    removeConsumerDiscovery(config.home, process.pid);
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    // The UI keeps long-lived SSE connections open. `server.close()` stops new requests but waits
    // for those streams forever, which made `salidium stop` hang whenever its browser tab was
    // still open. Stop accepting first, then terminate the authenticated loopback connections.
    server.closeAllConnections();
    await closed;
    pages.close();
    words.close();
    recentChecks.close();
    registry.close();
    // Whatever Salidium started ends with it.
    await endHelpers();
    removeAsked();
    try {
      historyCleaning.leave();
    } catch (err) {
      // The next start then looks once more at the sessions that were written since the last one.
      log.warn('the time of the last write was not kept', { err: String(err) });
    }
    store.close();
    forgetToken();
    try {
      const current = readDaemonJson(config.home);
      if (current?.pid === process.pid) unlinkSync(paths.daemonJson);
    } catch {
      /* ignore */
    }
  };
  let ending: Promise<void> | undefined;
  const stop = () => {
    ending ??= end();
    return ending;
  };
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  try {
    const address = server.address();
    port = typeof address === 'object' && address ? address.port : config.port;
    writeRelayScript(paths.hooksDir, config.home);
    const daemonJson: DaemonJson = {
      pid: process.pid,
      port,
      token,
      startedAt,
      version: runtimeVersion,
      protocolVersion: PROTOCOL_VERSION,
      storeSchemaVersion: SCHEMA_VERSION,
    };
    sharedFolders.start();
    if (config.gitEnrichment) {
      git.start();
      // Reading where a changed file lives is repository observation too, under the same switch.
      locations.start();
    }
    // Recover the spool before publishing daemon.json, not after. The file is what both the CLI's
    // readiness probe and every relay treat as "there is a daemon here", and the first drain is the
    // one moment a fresh daemon is busiest: announcing first meant a backlog could make `salidium
    // start` report that the daemon had not started while it was in fact reading, which invites a
    // retry that opens a second writer on the store.
    hooks.startSpoolWatcher();
    writePrivateJsonAtomic(paths.daemonJson, daemonJson);
    writeConsumerDiscovery(config.home, discovery());
    await companion.apply();
    // Before anything is read: what is too old for this start to reach is a gap.
    try {
      checkImportReach(config.home, config.historyDays);
    } catch (err) {
      log.warn('the last read could not be compared with this start', { err: String(err) });
    }
    const initialBackfill = Promise.all([
      tailer.start(config.userHome, config.historyDays),
      storeTailer.start(config.userHome, config.historyDays),
    ]);
    log.info('salidium daemon listening', {
      port,
      home: config.home,
      providers: adapters.map((a) => a.id),
    });

    // Retention is deliberately opt-in and session-granular. Run the first bounded pass only after
    // startup discovery has loaded every currently active transcript. The registry, rather than the
    // store directly, excludes all loaded coordinators and broadcasts removals to connected clients.
    const retentionSweepIntervalMs =
      overrides.retentionSweepIntervalMs ?? DEFAULT_RETENTION_SWEEP_INTERVAL_MS;
    const applyRetention = () => {
      if (stopped || !initialBackfillComplete || store.usageBackfillProgress?.().complete === false)
        return;
      if (store.isRebuilding?.()) return void registry.whenWritable().then(applyRetention);
      try {
        settleRetention();
        if (store.retentionPolicy() === 'forever') return;
        const removed = registry.applyRetention();
        if (removed.sessions.length > 0) {
          log.info('retention sweep removed inactive sessions', {
            policy: removed.policy,
            sessions: removed.sessions.length,
            events: removed.eventCount,
            bytes: removed.bytes,
          });
        }
      } catch (err) {
        log.warn('retention sweep failed; will retry', { err: String(err) });
      }
    };
    void initialBackfill
      .then(() => {
        initialBackfillComplete = true;
        noteRead();
        applyRetention();
      })
      .catch((err) => {
        if (!stopped) log.warn('initial backfill failed; retention deferred', { err: String(err) });
      })
      .finally(() => {
        startIsRead = true;
      });
    // A file that never answers must not keep the update from ever beginning.
    updateWaitTimer = setTimeout(() => {
      startIsRead = true;
    }, overrides.historyUpdateWaitMs ?? HISTORY_UPDATE_WAIT_MS);
    updateWaitTimer.unref();
    retentionTimer = setInterval(applyRetention, retentionSweepIntervalMs);
    retentionTimer.unref();

    // Schema upgrades never traverse the archive before listen. The same reviewed runtime advances
    // historical accounting on a separate worker event loop and SQLite connection; a crash resumes
    // at the durable cursor, while HTTP health and control remain isolated from reconstruction.
    const startUsageBackfillWorker = () => {
      if (
        stopped ||
        !store.advanceUsageBackfill ||
        store.usageBackfillProgress?.().complete !== false
      )
        return;
      const runtime = process.argv[1];
      if (!runtime) {
        log.warn('historical usage preparation could not locate the running Salidium runtime');
        return;
      }
      const worker = new Worker(resolve(runtime), {
        argv: ['__usage-backfill', paths.db],
      });
      usageBackfillWorker = worker;
      worker.unref();
      worker.once('error', (error) =>
        log.warn('historical usage preparation worker failed', { err: String(error) }),
      );
      worker.once('exit', (code) => {
        if (usageBackfillWorker !== worker) return;
        usageBackfillWorker = undefined;
        if (stopped) return;
        const progress = store.usageBackfillProgress?.();
        if (code === 0 && progress?.complete) {
          log.info('historical usage preparation complete', {
            scannedEvents: progress.scannedEvents,
          });
          applyRetention();
          return;
        }
        log.warn('historical usage preparation stopped; will retry', {
          code,
          scannedEvents: progress?.scannedEvents ?? 0,
        });
        usageBackfillRetryTimer = setTimeout(startUsageBackfillWorker, 1_000);
        usageBackfillRetryTimer.unref();
      });
    };
    startUsageBackfillWorker();
    // What a stop in the middle of a deletion left.
    void eraseForgotten();
    const notCleaned = (when: string) => (err: unknown) =>
      log.warn(`answers of other agents were not cleaned; it is tried ${when}`, {
        err: String(err),
      });
    void cleanOlderAnswers(registry, pages, () => stopped, notCleaned('again')).catch(
      notCleaned('at the next start'),
    );
    if (overrides.historyWarmup !== false) {
      void historyWarmup.startRecent().then(() => {
        recentIsRenewed = true;
      });
      // It notes at once that it is to be done, and waits with the first session.
      historyCleaning.start();
      void historyCleaning.sessionsSettled().then(() => {
        if (!stopped) historyWarmup.start();
      });
      void historyCleaning.settled().then(tidyStore);
    }

    const sampleOperations = () => {
      if (stopped) return;
      try {
        const snapshot = operationsSnapshot();
        const effective = operationalConfig();
        try {
          if (!store.isRebuilding?.()) retainHealthSample(store, snapshot, effective);
          sampleFailure = undefined;
        } catch (error) {
          sampleFailure = writeFailure(error);
          log.warn('health sampling failed; will retry', { err: String(error) });
        }
        const failure = storeWriteFailure();
        saidUnwritable = failure !== undefined;
        saidShortOfRoom = shortOfRoom(config.home) !== undefined;
        void evaluateLocalAlerts(config.home, snapshot, effective, {
          writeFailure: failure,
          ...(effective.values.alerts.nativeNotifications.value ? { sink: alertSink } : {}),
        }).catch((error) =>
          log.warn('local alert evaluation failed; will retry', { err: String(error) }),
        );
      } catch (error) {
        log.warn('local alert evaluation failed; will retry', { err: String(error) });
      }
    };
    const scheduleHealthSample = () => {
      if (stopped) return;
      const seconds = operationalConfig().values.health.sampleIntervalSeconds.value;
      healthTimer = setTimeout(() => {
        sampleOperations();
        scheduleHealthSample();
      }, seconds * 1000);
      healthTimer.unref();
    };
    refreshHealthSampling = () => {
      if (healthTimer) clearTimeout(healthTimer);
      sampleOperations();
      scheduleHealthSample();
    };
    refreshHealthSampling();

    const reconcileCollectionPause = () => {
      const markerExists = existsSync(join(config.home, HOOK_PAUSE_FILE));
      if (collectionPaused && markerExists && expireCollectionPause(config.home)) {
        collectAgain();
        log.info('collection pause expired');
        return;
      }
      if (collectionPaused && !markerExists) {
        collectAgain();
        log.info('collection resumed');
      } else if (!collectionPaused && markerExists) {
        collectionPaused = true;
        tailer.pause();
        storeTailer.pause();
        knowPauses();
        log.info('collection paused', { expiresAt: readCollectionPause(config.home)?.expiresAt });
      }
    };
    let secondsOrphaned = 0;
    const checkOwnRecord = () => {
      // A record that is there but cannot be read right now says nothing about who owns it.
      const owner = existsSync(paths.daemonJson) ? readDaemonJson(config.home)?.pid : null;
      secondsOrphaned = owner === undefined || owner === process.pid ? 0 : secondsOrphaned + 1;
      if (secondsOrphaned === 2) overrides.onOrphaned?.();
    };

    collectionControlTimer = setInterval(() => {
      checkOwnRecord();
      reconcileCollectionPause();
      refreshGapsIfChanged();
    }, 1000);
    collectionControlTimer.unref();
    readUntilTimer = setInterval(noteRead, 60_000);
    readUntilTimer.unref();
    return {
      config,
      port,
      token,
      registry,
      hooks,
      tailer,
      collectionStatus,
      operationsSnapshot,
      pauseCollection: setCollectionPaused,
      resumeCollection: setCollectionActive,
      companionStatus: companion.status,
      stop,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}

export { writeRelayScript } from './ingest/relayScript.ts';
