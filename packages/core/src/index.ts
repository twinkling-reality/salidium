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
export { computeSessionDelta } from './canvas/computeSessionDelta.ts';
export type {
  SessionStructuralSummary,
  StructuralAffectedTestItem,
  StructuralContractItem,
  StructuralDataflowItem,
  StructuralInvariantItem,
  StructuralSoundnessItem,
} from './canvas/structuralSummary.ts';
export type {
  CanvasViewAlgebraResult,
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
export { byteLabelVectors, formatBytes } from './format/bytes.ts';
export { localTime } from './format/localTime.ts';
export { cloneState, replayEvents } from './history/replay.ts';
export { lastExchange } from './projections/lastExchange.ts';
export * from './projections/projectSession.ts';
export {
  effectiveStatus,
  summarizeSession,
  WORKING_STALE_MS,
} from './projections/summarizeSession.ts';
export { givesSensitiveCommand } from './redaction/givenCommands.ts';
export { type Forms, inSteps, isSecretName, likelyGiven } from './redaction/givenSecrets.ts';
export { KnownValues } from './redaction/knownValues.ts';
export {
  isOwnSummary,
  isOwnText,
  OWN_SESSION_TITLE,
  withoutOwnText,
} from './redaction/ownSessions.ts';
export type { RedactionContext } from './redaction/redactEvent.ts';
export {
  redactEvent,
  refusesSensitiveFile,
  searchesSensitiveTree,
} from './redaction/redactEvent.ts';
export type { RedactionFinding, RedactionResult, Redactor } from './redaction/redactText.ts';
export {
  createRedactor,
  holdsHidden,
  OWN_PLACEHOLDER,
  redactAlways,
  shannonEntropy,
} from './redaction/redactText.ts';
export {
  literalValue,
  scriptTexts,
  TEXT_LITERAL,
  withoutComments,
} from './redaction/scriptTexts.ts';
export {
  inFolder,
  inFolderOf,
  isCredentialDumpCommand,
  isRefusedRead,
  isSensitiveMcpFileRead,
  isSensitivePath,
  isSensitiveUri,
  refusedReads,
  SUPPRESSED,
  tellsOfFiles,
  UNTOLD,
} from './redaction/sensitivePaths.ts';
export {
  opensNoSensitive,
  patchesSensitiveFile,
  touchesSensitiveText,
  withoutSensitiveWrites,
} from './redaction/sensitiveWrites.ts';
export { type StepKind, textId, toldApart } from './redaction/stepIds.ts';
export {
  commandsNamedIn,
  recordsSensitiveCommand,
  typedCommand,
  withoutProgramValues,
} from './redaction/typedCommands.ts';
export { REDACTION_VERSION } from './redaction/version.ts';
export { nativePath, wholePath } from './shell/nativePath.ts';
export { withinSteps } from './shell/readingSteps.ts';
export { accountOf, cutWord, type Message, messageAfter } from './state/accounts.ts';
export { askedWords, basename, clip, shortSha, unnumbered } from './state/changeLog.ts';
export { withoutPrivate } from './state/commandWrites.ts';
export { createInitialState, REDUCER_VERSION, reviveState } from './state/createInitialState.ts';
export { deriveStatus } from './state/deriveStatus.ts';
export { canBeHidden, joinedWords, valuesIn, withoutValues } from './state/hiddenWords.ts';
export { ownEntry, setEntry } from './state/keyedRecord.ts';
export { applyEvent, describeVerification } from './state/reducer.ts';
export * from './state/runState.ts';
export { noteNames, storedNames } from './state/storedPaths.ts';
export { AT_ONCE, isOneMoment, type Way, wayOf } from './state/ways.ts';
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
} from './verification/deriveVerification.ts';
export { pathBelow } from './verification/folders.ts';
export type { JudgedFile, JudgedRun } from './verification/judgeRuns.ts';
export {
  compareRuns,
  coversFile,
  newestRun,
  ofTheFiles,
  openFailures,
} from './verification/judgeRuns.ts';
export { judgeSession, type SessionJudgment } from './verification/judgeSession.ts';
export { parseRunnerOutput, stripAnsi } from './verification/parseRunnerOutput.ts';
