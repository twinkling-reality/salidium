/**
 * @salidium/adapter-kit: the contract every provider adapter implements, plus small helpers
 * shared by adapters (excerpts, hunk line counting, tool titles). Adapters are pure parsers:
 * they turn provider records and hook payloads into canonical events and never touch I/O.
 * The daemon owns file watching, tailing, HTTP ingress, and persistence.
 */
export { textId, toldApart } from '@salidium/core';
export { endGroup, signalGroup } from './processGroup.ts';
export type {
  HookedCall,
  HookParseContext,
  ProviderAdapter,
  RecordParser,
  RecordParserContext,
  SessionFileMatch,
} from './providerAdapter.ts';
export {
  type HookEventBudget,
  type HookPressureClass,
  PROVIDER_ADAPTER_CONTRACT_VERSION,
  type ProviderDescriptor,
  ProviderRegistry,
} from './providerRegistry.ts';
export {
  asObject,
  asString,
  countHunkLines,
  countLines,
  excerpt,
  hunksFromUnifiedDiff,
  inputMark,
  normalizeProviderTimestamp,
  parseMarkdownPlan,
  pathArgumentMetadata,
  safeJson,
} from './recordHelpers.ts';
export { ofSensitiveFile, ofSensitivePatch, shownOfSensitiveFile } from './sensitiveFiles.ts';
export {
  expandSourceEntry,
  expandSourceList,
  MAX_PATTERN_MATCHES,
  MAX_SOURCE_ENTRIES,
  type ParsedSourceList,
  parseSourceList,
  removedFromPattern,
  type SourceEntry,
} from './sourcePaths.ts';
export type {
  StoreCursor,
  StorePollBatch,
  StorePollRequest,
  StorePollResult,
  StoreRawRecord,
  StoreSource,
} from './storeSource.ts';
export {
  resolveSystemExecutable,
  resolveTrustedExecutable,
  type TrustedPathOptions,
  trustedPathEntries,
} from './trustedExecutable.ts';
export {
  isRandom,
  type Kept,
  labelsOf,
  likelySecrets,
  NOT_KEPT,
  withoutSecrets,
} from './typedAnswers.ts';
