export {
  CLAUDE_EXTRA_DIRS_ENV,
  claudeCodeAdapter,
  claudeCodeConfigDir,
  claudeCodeProvider,
  extraClaudeDirs,
} from './claudeCodeAdapter.ts';
export type { HookCommandSpec, HookGroup } from './hookConfig.ts';
export { buildClaudeCodeHooks, isSalidiumHook, SALIDIUM_HOOK_MARKER } from './hookConfig.ts';
export {
  CLAUDE_CODE_HOOK_EVENT_BUDGET,
  CLAUDE_CODE_HOOK_EVENTS,
  parseClaudeCodeHookPayload,
  transcriptPathFromClaudeCodeHook,
} from './hookPayloads.ts';
export { promptIn } from './prompts.ts';
export { mapPlanUpdate, mapToolInput, mapToolResult, parseFailure } from './toolMapping.ts';
export { ClaudeCodeTranscriptParser, contentText } from './transcriptParser.ts';
