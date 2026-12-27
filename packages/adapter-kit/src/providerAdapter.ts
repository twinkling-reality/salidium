import type { CanonicalEvent, CanonicalTimestamp, ProviderId, ToolInput } from '@salidium/protocol';

export type { StoreSource } from './storeSource.ts';

export interface SessionFileMatch {
  /** Salidium session id (provider:providerSessionId) this file belongs to. */
  sessionId: string;
  providerSessionId: string;
  /** Sub-agent lane id when the file is a subagent transcript. */
  agentId?: string;
}

export interface RecordParserContext {
  sessionId: string;
  providerSessionId: string;
  agentId?: string;
  path: string;
  /** Canonical instant this parser generation began observing the source. */
  observedAt: CanonicalTimestamp;
}

/**
 * Stateful parser for one provider session file. Adapters keep per-file state (e.g. the map
 * from tool call id to tool name/input) so a result record can be normalized without the daemon
 * knowing provider details. `parseRecord` receives one raw line and its 0-based line number.
 */
export interface RecordParser {
  parseRecord(line: string, lineNo: number): CanonicalEvent[];
  /** Flushes any buffered trailing events once the caller reaches the end of a file. */
  flush?(): CanonicalEvent[];
}

export interface HookParseContext {
  /** Exact UTC millisecond time the daemon received the payload (hooks carry no timestamps). */
  receivedAt: CanonicalTimestamp;
  /**
   * The name of this one run of the hook. No other run has it, and it is the same when the same run
   * reaches the daemon twice. Absent for a hook that came without one: an id is then made up, because
   * the time does not tell two apart that arrive together.
   */
  run?: string;
  /** Reads the last lines of the session file, for what a hook leaves out. */
  lastLines?: () => string[];
}

/** The call a result hook reports on. */
export interface HookedCall {
  callId: string;
  input: ToolInput;
}

export interface ProviderAdapter {
  readonly id: ProviderId;
  /** Directories to watch for session files (absolute; ~ expanded by the daemon). */
  sessionRoots(home: string): string[];
  /** Whether a path is a session file for this provider, and which session it belongs to. */
  matchSessionFile(path: string): SessionFileMatch | undefined;
  createRecordParser(ctx: RecordParserContext): RecordParser;
  /** Hook payload (already parsed JSON) → events. Returns [] for unknown/irrelevant payloads. */
  parseHookPayload(payload: unknown, ctx: HookParseContext): CanonicalEvent[];
  /**
   * The call a result hook belongs to, as the payload itself repeats it. Hooks arrive in any order,
   * so what a command was must not depend on its own hook having come first.
   */
  toolCallFromHook?(payload: unknown): HookedCall | undefined;
  /** Extracts the transcript path a hook payload advertises, so the daemon can start tailing. */
  transcriptPathFromHook(
    payload: unknown,
  ): { sessionId: string; path: string; cwd?: string } | undefined;
}
