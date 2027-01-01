export type {
  CompanionConfig,
  CompanionTlsConfig,
  DiscoveredCompanionAddresses,
  EnableCompanionOptions,
} from './companion/config.ts';
export {
  COMPANION_CONFIG_FILE,
  companionBindHost,
  companionConfigPath,
  companionScheme,
  DEFAULT_COMPANION_BIND_HOST,
  defaultCompanionConfig,
  disableCompanionMode,
  discoverCompanionAddresses,
  enableCompanionMode,
  isLoopbackAddress,
  loadCompanionConfig,
  localNetworkAddresses,
  saveCompanionConfig,
} from './companion/config.ts';
export type {
  CompanionCredentialRecord,
  IssuedCompanionCredential,
} from './companion/credentials.ts';
export {
  COMPANION_CREDENTIALS_FILE,
  COMPANION_TOKEN_PATTERN,
  COMPANION_TOKEN_PREFIX,
  CompanionCredentialVerifier,
  companionCredentialsPath,
  issueCompanionCredential,
  listCompanionCredentials,
  MAX_COMPANION_CREDENTIALS,
  revokeCompanionCredential,
  verifyCompanionToken,
} from './companion/credentials.ts';
export type { CompanionStatus } from './companion/listener.ts';
export { encodeQrMatrix, renderTerminalQr } from './companion/qr.ts';
export type { DaemonConfig } from './config/daemonConfig.ts';
export {
  DEFAULT_HISTORY_DAYS,
  DEFAULT_PORT,
  daemonPaths,
  resolveDaemonConfig,
  resolveSalidiumHome,
  validateSalidiumHistoryDays,
} from './config/daemonConfig.ts';
export type { ConsumerCredential } from './consumer/credentials.ts';
export {
  CONSUMER_CREDENTIALS_FILE,
  ConsumerCredentialVerifier,
  consumerCredentialPath,
  createConsumerCredential,
  listConsumerCredentials,
  MAX_CONSUMER_CREDENTIALS,
  revokeConsumerCredential,
} from './consumer/credentials.ts';
export { CONSUMER_DISCOVERY_FILE, consumerDiscoveryPath } from './consumer/discovery.ts';
export type {
  DaemonHandle,
  DaemonJson,
  LoginStartControl,
  StartDaemonOptions,
  StoredSettings,
} from './daemon.ts';
export {
  defaultUiDist,
  readDaemonJson,
  readSettings,
  startDaemon,
  writeRelayScript,
  writeSettings,
} from './daemon.ts';
export type {
  ExplainerBackend,
  ExplainerBackendRequest,
  ExplainerBackendResult,
  ExplainerMode,
  ExplainerStatus,
} from './enrich/explainerBackends.ts';
export { getExplainerStatus } from './enrich/explainerBackends.ts';
export { resolveOllamaEndpoint } from './enrich/ollamaBackend.ts';
export { makeStoredIndex } from './explorer/indexAside.ts';
export { REQUESTED_PAUSE } from './ingest/collectionGaps.ts';
export type { CollectionPause } from './ingest/collectionState.ts';
export {
  endStop,
  expireCollectionPause,
  observeCollectionStatus,
  pauseCollection,
  readCollectionPause,
  resumeCollection,
} from './ingest/collectionState.ts';
export type {
  BuiltInHookProvider,
  HookConfigurationInspection,
  HookConfigurationStatus,
} from './ingest/hookConfiguration.ts';
export {
  connectBuiltInHooks,
  disconnectBuiltInHooks,
  inspectBuiltInHooks,
} from './ingest/hookConfiguration.ts';
export { HOOK_PAUSE_FILE, HOOK_PAUSE_LEASE_MS } from './ingest/limits.ts';
export {
  parseSettings,
  readProviderSettings,
  readSettingsText,
  settingsJson,
  updateProviderSettings,
  writeSettingsText,
} from './ingest/providerSettingsFile.ts';
export type {
  GetTriadStatusOptions,
  NoruTriadStatus,
  PalateTriadStatus,
  SeorakTriadStatus,
  TriadBridgeOptions,
  TriadStatus,
} from './integrations/triadBridge.ts';
export {
  DEFAULT_SEORAK_URL,
  DEFAULT_TRIAD_CACHE_TTL_MS,
  DEFAULT_TRIAD_TIMEOUT_MS,
  TriadBridge,
} from './integrations/triadBridge.ts';
export type {
  ComputeSessionFreshnessOptions,
  CrossLaneOverlap,
  CrossLaneSessionDescriptor,
  FreshnessPeerInput,
  PeerSessionEntry,
  ReverseImportGraph,
  SessionLinks,
  SessionLinksDeps,
} from './links/sessionLinks.ts';
export {
  changedFiles,
  computeCrossLaneOverlaps,
  computeSessionFreshness,
  computeSessionLinks,
  createSessionLinks,
  SessionExecutionLinksSchema,
  sessionAnchors,
  withholdMapText,
} from './links/sessionLinks.ts';
export {
  DEFAULT_LOG_FILES,
  DEFAULT_LOG_MAX_BYTES,
  rotateLogFile,
} from './logging/logger.ts';
export type { AlertSink } from './operations/alerts.ts';
export {
  acknowledgeLocalAlert,
  evaluateLocalAlerts,
  NoopAlertSink,
  readLocalAlerts,
} from './operations/alerts.ts';
export type {
  OperationalConfigBackend,
  OperationalConfigKey,
  OperationalConfigRead,
} from './operations/configuration.ts';
export {
  chooseRetentionPolicy,
  configurationStamp,
  createFileOperationalConfigBackend,
  DEFAULT_OPERATIONAL_CONFIG,
  isOperationalConfigKey,
  migrateOperationalConfig,
  migrateRetentionPolicy,
  OPERATIONAL_CONFIG_KEYS,
  operationalConfigPaths,
  readOperationalConfig,
  reconcileRetention,
  resetOperationalConfig,
  resetRetentionCopy,
  resolveOperationalConfig,
  retentionInForce,
  setOperationalConfigValue,
  updateOperationalConfig,
} from './operations/configuration.ts';
export type {
  DiagnosticBundleInput,
  DiagnosticBundleResult,
  DiagnosticRedaction,
} from './operations/diagnostics.ts';
export {
  createDiagnosticBundle,
  diagnosticManifest,
  MAX_DIAGNOSTIC_LOG_BYTES,
  redactDiagnosticValue,
} from './operations/diagnostics.ts';
export { roomAdvice, shortOfRoom } from './operations/diskRoom.ts';
export { codeCopiesSize, storeFileSizes } from './operations/files.ts';
export {
  calculateHealthEstimates,
  collectionStatusFromHealth,
  createHealthSnapshot,
  inspectQueue,
  MAX_HEALTH_SAMPLES,
  MAX_QUEUE_STATUS_FILES,
  oldestWaitingAt,
  retainHealthSample,
  sampleFromSnapshot,
} from './operations/health.ts';
export type {
  MaintenanceLock,
  QueueDrainResult,
  StorageOptimizationPreflight,
} from './operations/maintenance.ts';
export {
  acquireMaintenanceLock,
  maintenancePaths,
  readMaintenanceState,
  runQueueDrainMaintenance,
  runRetentionCompactionMaintenance,
  runStorageOptimizationMaintenance,
  storageOptimizationPreflight,
  transitionMaintenance,
} from './operations/maintenance.ts';
export {
  NativeAlertSink,
  type NativeNotificationInvocation,
  type NativeNotificationOptions,
  resolveNativeNotification,
} from './operations/nativeNotifications.ts';
export { MapOverBound } from './projectMap/build.ts';
export { ProjectMapCache } from './projectMap/cache.ts';
export { GitReadError, locateObjectStore } from './projectMap/gitObjects.ts';
export { readHeadCommit } from './projectMap/head.ts';
export { mainRootOf } from './projectMap/mainRoot.ts';
export {
  allowRepository,
  listOptedInRepositories,
  PROJECT_MAP_REPOSITORIES_FILE,
  projectMapRepositoriesPath,
  revokeRepository,
} from './projectMap/optIn.ts';
export { DaemonProjectMapService } from './projectMap/service.ts';
export type { WorkingTreeOverlayOptions } from './projectMap/workingTreeOverlay.ts';
export {
  applyWorkingTreeOverlay,
  MAX_OVERLAY_FILE_BYTES,
  MAX_OVERLAY_FILES,
  normalizeOverlayCandidatePath,
  overlayWorkingTree,
} from './projectMap/workingTreeOverlay.ts';
export { effectiveCadence } from './sessions/sessionCoordinator.ts';
export { type AnotherAgent, SessionPages } from './sessions/sessionPage.ts';
export { storedPage } from './sessions/storedPage.ts';
export { finishSetup, setupComesUp } from './setup/firstStart.ts';
export { compactionShortage } from './storage/compactionRoom.ts';
export {
  type ErasedCopies,
  eraseCodeCopies,
  eraseCopies,
  insideRepository,
  stoppedAfterCopies,
  withCopies,
} from './storage/eraseCopies.ts';
export { type ErasedOutside, eraseOutsideStore } from './storage/eraseOutside.ts';
export {
  claimHistory,
  HistoryInUseError,
  historyHolder,
  historyIsClaimed,
} from './storage/historyClaim.ts';
export type {
  StoreLayoutInspection,
  StoreOptimizationOptions,
  StoreOptimizationResult,
} from './storage/optimizeStore.ts';
export {
  inspectStoreLayout,
  optimizeStoreLayout,
  removeStaleStoreCopies,
} from './storage/optimizeStore.ts';
export type {
  AuditMessageRow,
  CheckpointRow,
  HealthHistorySample,
  RawRecordFingerprint,
  ReingestJob,
  RetentionDays,
  RetentionPreview,
  SalidiumStore,
  SalidiumStoreFactory,
  SessionSearchResult,
  SourceCursor,
  UsageTotals,
} from './storage/salidiumStore.ts';
export {
  createSqliteStore,
  EVENT_COMPRESS_MIN_BYTES,
  INGEST_PARSER_REVISION,
  MAX_RAW_FINGERPRINT_CONFLICTS,
  OPTIMIZED_STORE_PAGE_SIZE,
  SCHEMA_VERSION,
  SqliteStore,
  STORAGE_LAYOUT_VERSION,
} from './storage/sqliteStore.ts';
export { storeDamage } from './storage/storeDamage.ts';
export { inDatabaseUsedSince } from './storage/unreadWork.ts';
