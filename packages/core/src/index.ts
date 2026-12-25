/**
 * @salidium/core — pure derivation of semantic state from canonical events.
 * No I/O, no DOM, no Node APIs: runs identically in the daemon, the browser, and tests.
 */

export type {
  CanvasLinksInput,
  ComposeCanvasSpecOptions,
} from './canvas/composeCanvasSpec.ts';
export {
  collectValidCanvasRefs,
  composeCanvasBrief,
  composeCanvasSpec,
  sanitizeBriefProse,
  scoreFileSalience,
  VERIFICATION_METHODS,
} from './canvas/composeCanvasSpec.ts';
export type {
  FileDeltaEntry,
  SessionDeltaScope,
  SessionDeltaSummary,
} from './canvas/computeSessionDelta.ts';
export {
  computeSessionDelta,
  resolveAutoCanvasLens,
} from './canvas/computeSessionDelta.ts';
export type {
  CanvasViewAlgebraResult,
  CanvasViewMatch,
  CanvasViewQuery,
  CompiledSteeringBrief,
  SteeringActionKind,
  SteeringBrief,
  SteeringIntent,
} from './canvas/viewAlgebraAndSteering.ts';
export {
  compileSteeringBrief,
  deltaCountsText,
  evaluateCanvasViewQuery,
  evaluateViewQuery,
  failingCheckText,
  parseCanvasViewQuery,
  parseSteeringCommand,
} from './canvas/viewAlgebraAndSteering.ts';
export type {
  Classification,
  Confidence,
  ExtractedClaim,
} from './claims/classifyAgentMessage.ts';
export {
  CLAIM_THRESHOLD,
  classifyAgentMessage,
  classifySegment,
  extractClaims,
  headlineOf,
  isAsserted,
  looksLikeTask,
} from './claims/classifyAgentMessage.ts';
export {
  extractFileReferents,
  groundSessionClaimsAndPlan,
} from './claims/groundSessionClaims.ts';
export { markdownShape, plainText } from './claims/markdown.ts';
export { type SaidAndRecorded, saidAndRecorded } from './claims/saidAndRecorded.ts';
export { byteLabelVectors, formatBytes } from './format/bytes.ts';
export { localTime } from './format/localTime.ts';
export { cloneState, replayEvents } from './history/replay.ts';
export { type LastExchange, lastExchange } from './projections/lastExchange.ts';
export * from './projections/projectSession.ts';
export {
  effectiveStatus,
  summarizeSession,
  WORKING_STALE_MS,
} from './projections/summarizeSession.ts';
export type {
  EvidenceCatalogItem,
  QuerySessionOptions,
  SessionCallerMatch,
  SessionQueryCoverage,
  SessionQueryEvidenceItem,
  SessionQueryIntent,
  SessionQueryResult,
  SessionQuerySuggestedAction,
  SessionStarterQuestion,
} from './query/querySession.ts';
export {
  buildSessionEvidenceCatalog,
  buildSessionStarterQuestions,
  querySession,
} from './query/querySession.ts';
export type {
  SessionStructuralSummary,
  StructuralAffectedTestItem,
  StructuralContractItem,
  StructuralDataflowItem,
  StructuralInvariantItem,
  StructuralSoundnessItem,
} from './query/structuralSummary.ts';
export {
  buildExplorerDeepLink,
  hasBlockingStructuralFindings,
  hasStructuralFindings,
} from './query/structuralSummary.ts';
export { givesSensitiveCommand } from './redaction/givenCommands.ts';
export {
  isOwnSummary,
  isOwnText,
  OWN_SESSION_TITLE,
  withoutOwnText,
} from './redaction/ownSessions.ts';
export type { RedactionContext } from './redaction/redactEvent.ts';
export { redactEvent } from './redaction/redactEvent.ts';
export type { RedactionFinding, RedactionResult, Redactor } from './redaction/redactText.ts';
export { createRedactor, redactAlways, shannonEntropy } from './redaction/redactText.ts';
export { literalValue, scriptTexts, TEXT_LITERAL } from './redaction/scriptTexts.ts';
export {
  isCredentialDumpCommand,
  isRefusedRead,
  isSensitiveMcpFileRead,
  isSensitivePath,
  isSensitiveUri,
  refusedReads,
  SUPPRESSED,
} from './redaction/sensitivePaths.ts';
export {
  patchesSensitiveFile,
  touchesSensitiveText,
  withoutSensitiveWrites,
} from './redaction/sensitiveWrites.ts';
export {
  recordsSensitiveCommand,
  typedCommand,
  withoutProgramValues,
} from './redaction/typedCommands.ts';
export { REDACTION_VERSION } from './redaction/version.ts';
export { basename, clip, shortSha } from './state/changeLog.ts';
export { withoutPrivate } from './state/commandWrites.ts';
export { createInitialState, REDUCER_VERSION, reviveState } from './state/createInitialState.ts';
export { deriveStatus } from './state/deriveStatus.ts';
export { ownEntry, setEntry } from './state/keyedRecord.ts';
export { applyEvent, describeVerification } from './state/reducer.ts';
export * from './state/runState.ts';
export { explainRun } from './state/verificationReducer.ts';
export {
  classifyCommand,
  detectDestructiveCommand,
  detectGitWork,
} from './verification/classifyCommand.ts';
export type {
  CoversCodeMethod,
  LegacyMcpActivityLike,
  NoruCaptureMetadata,
} from './verification/deriveVerification.ts';
export {
  COVERS_CODE_METHODS,
  coversCodeVerification,
  deriveMcpVerification,
  deriveVerifications,
  extractNoruCaptureMetadata,
  isCodeCoveringMethod,
} from './verification/deriveVerification.ts';
export { pathBelow } from './verification/folders.ts';
export type { JudgedFile, JudgedRun } from './verification/judgeRuns.ts';
export {
  beganAfter,
  compareRuns,
  coversFile,
  newestRun,
  openFailures,
} from './verification/judgeRuns.ts';
export { judgeSession, type SessionJudgment } from './verification/judgeSession.ts';
export { parseRunnerOutput, stripAnsi } from './verification/parseRunnerOutput.ts';
