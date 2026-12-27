import { randomUUID } from 'node:crypto';
import type { HookedCall, HookParseContext } from '@salidium/adapter-kit';
import { asObject, asString, excerpt, inputMark, ofSensitiveFile } from '@salidium/adapter-kit';
import { inFolder } from '@salidium/core';
import {
  type CanonicalEvent,
  type EventSource,
  makeEventId,
  makeSessionId,
} from '@salidium/protocol';
import { isMachineNotice, promptIn } from './prompts.ts';
import { mapPlanUpdate, mapToolInput, mapToolResult, parseFailure, ranIn } from './toolMapping.ts';
import { withoutTypedSecret } from './typedWords.ts';

/** Hook events Salidium subscribes to (see hookConfig.ts). */
export const CLAUDE_CODE_HOOK_EVENTS = [
  'SessionStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'PermissionRequest',
  'Notification',
  'SubagentStart',
  'SubagentStop',
  'TaskCreated',
  'TaskCompleted',
  'Stop',
  'StopFailure',
  'PostCompact',
  'CwdChanged',
  'SessionEnd',
] as const;

export const CLAUDE_CODE_HOOK_EVENT_BUDGET = {
  expectedPerTurn: { fixed: 2, perToolCall: 2 },
  events: CLAUDE_CODE_HOOK_EVENTS.map((name) => ({
    name,
    pressure:
      name === 'PreToolUse'
        ? ('shed-first' as const)
        : name === 'PostToolUse'
          ? ('shed-second' as const)
          : ['SessionEnd', 'Stop', 'SubagentStart', 'SubagentStop', 'PermissionRequest'].includes(
                name,
              )
            ? ('lifecycle' as const)
            : ('retain' as const),
  })),
} as const;

/**
 * Normalizes one Claude Code hook payload (the JSON Claude Code writes to the hook's stdin)
 * into canonical events. Tool observations keep a `hook` suffix so the durable transcript can be
 * retained too; the reducer reconciles the pair by deterministic information/source fidelity.
 */
export function parseClaudeCodeHookPayload(
  payload: unknown,
  ctx: HookParseContext,
): CanonicalEvent[] {
  const p = asObject(payload);
  if (!p) return [];
  const providerSessionId = asString(p.session_id);
  const eventName = asString(p.hook_event_name);
  if (!providerSessionId || !eventName) return [];
  const sessionId = makeSessionId('claude-code', providerSessionId);
  const ts = ctx.receivedAt;
  const agentId = asString(p.agent_id);
  const turnId = asString(p.prompt_id);
  const source: EventSource = { provider: 'claude-code', channel: 'hook' };
  const base = (id: string) => ({
    id,
    sessionId,
    ts,
    tsSource: 'ingest' as const,
    agentId,
    turnId,
    source,
  });
  // What no record tells has no other name than that of the hook that told it.
  const run = ctx.run ?? randomUUID();

  switch (eventName) {
    case 'SessionStart': {
      const reason = asString(p.source) ?? 'startup';
      return [
        {
          ...base(makeEventId(sessionId, 'session', 'start', reason, run)),
          agentId: undefined,
          kind: 'session.started',
          cwd: asString(p.cwd) ?? '',
          model: asString(p.model),
          reason,
          title: asString(p.session_title),
          transcriptPath: asString(p.transcript_path),
        },
      ];
    }
    case 'UserPromptSubmit': {
      const prompt = asString(p.prompt) ?? '';
      // Nothing to tell, but the session was used at this time.
      if (isMachineNotice(prompt, undefined))
        return [
          { ...base(makeEventId(sessionId, 'session', 'used', run)), kind: 'session.updated' },
        ];
      const id = turnId ?? `h${run}`;
      const ex = excerpt(promptIn(prompt), 4000, 1000);
      return [
        {
          // What the person adds while the agent works comes under the same prompt id, and so does a
          // request that waited for stop hooks.
          ...base(makeEventId(sessionId, 'turn', id, 'start', 'hook', run)),
          turnId: id,
          kind: 'turn.started',
          prompt: ex.text,
          promptTruncated: ex.truncated || undefined,
        },
      ];
    }
    case 'PreToolUse': {
      const callId = asString(p.tool_use_id);
      const toolName = asString(p.tool_name) ?? 'unknown';
      if (!callId) return [];
      const mapped = mapToolInput(toolName, p.tool_input);
      return [
        {
          ...base(makeEventId(sessionId, 'tool', callId, 'call', 'hook')),
          kind: 'tool.called',
          callId,
          toolName,
          input: ranIn(mapped.input, asString(p.cwd)),
          title: mapped.title,
          withheld: mapped.withheld,
          inputMark: inputMark(p.tool_input),
        },
      ];
    }
    case 'PostToolUse': {
      const callId = asString(p.tool_use_id);
      const toolName = asString(p.tool_name) ?? 'unknown';
      if (!callId) return [];
      const mapped = mapToolResult(
        toolName,
        p.tool_input,
        p.tool_response,
        typeof p.tool_response === 'string' ? p.tool_response : undefined,
      );
      const durationMs = typeof p.duration_ms === 'number' ? Math.round(p.duration_ms) : undefined;
      const events: CanonicalEvent[] = [
        {
          ...base(makeEventId(sessionId, 'tool', callId, 'result', 'hook')),
          kind: 'tool.completed',
          callId,
          toolName,
          result: mapped.result,
          isError: false,
          durationMs,
          secrets: mapped.secrets,
          withheld: mapped.withheld,
        },
      ];
      const plan = mapPlanUpdate(toolName, p.tool_input, p.tool_response);
      if (plan && plan.items.length > 0 && !agentId)
        events.push({
          ...base(makeEventId(sessionId, 'plan', callId)),
          kind: 'plan.updated',
          mode: plan.mode,
          items: plan.items,
          ...(plan.explanation ? { explanation: plan.explanation } : {}),
        });
      return events;
    }
    case 'PostToolUseFailure': {
      const callId = asString(p.tool_use_id);
      const toolName = asString(p.tool_name) ?? 'unknown';
      if (!callId) return [];
      const error = asString(p.error) ?? 'error';
      const said = withoutTypedSecret(error, asObject(p.tool_input)?.questions);
      const f = parseFailure(said.text, toolName);
      const mapped = mapToolInput(toolName, p.tool_input);
      const path = 'path' in mapped.input ? mapped.input.path : undefined;
      const errorWithheld =
        path !== undefined
          ? inFolder(asString(p.cwd), () => ofSensitiveFile(path, said.text))
          : undefined;
      const withheld = [mapped.withheld, errorWithheld].filter(Boolean).join('\n') || undefined;
      const durationMs = typeof p.duration_ms === 'number' ? Math.round(p.duration_ms) : undefined;
      return [
        {
          ...base(makeEventId(sessionId, 'tool', callId, 'failed', 'hook')),
          kind: 'tool.failed',
          callId,
          toolName,
          ...f,
          ...(p.is_interrupt === true ? { cause: 'interrupted', interrupted: true } : {}),
          durationMs,
          secrets: said.secrets,
          withheld,
        },
      ];
    }
    case 'PermissionRequest': {
      const toolName = asString(p.tool_name) ?? 'tool';
      const mapped = mapToolInput(toolName, p.tool_input);
      return [
        {
          ...base(makeEventId(sessionId, 'perm', run)),
          kind: 'permission.requested',
          toolName,
          summary: mapped.title,
          inputMark: inputMark(p.tool_input),
          ...(mapped.input.kind === 'command' ? { command: mapped.input.command } : {}),
        },
      ];
    }
    case 'Notification': {
      const message = asString(p.message) ?? '';
      const notificationType = asString(p.notification_type);
      return [
        {
          ...base(makeEventId(sessionId, 'notif', notificationType ?? 'n', run)),
          kind: 'notification',
          notificationType,
          message: excerpt(message, 300, 0).text,
        },
      ];
    }
    case 'SubagentStart': {
      if (!agentId) return [];
      return [
        {
          ...base(makeEventId(sessionId, 'subagent', agentId, 'start', 'hook', run)),
          agentId: undefined,
          kind: 'subagent.started',
          subagentId: agentId,
          agentType: asString(p.agent_type),
        },
      ];
    }
    case 'SubagentStop': {
      if (!agentId) return [];
      const last = asString(p.last_assistant_message);
      return [
        {
          ...base(makeEventId(sessionId, 'subagent', agentId, 'end', 'hook', run)),
          agentId: undefined,
          kind: 'subagent.ended',
          subagentId: agentId,
          lastMessage: last ? excerpt(last, 1500, 500).text : undefined,
        },
      ];
    }
    case 'TaskCreated': {
      const id = asString(p.task_id);
      const text = asString(p.task_subject) ?? '';
      // A subagent keeps its own tasks. They are no steps of the main plan.
      if (!id || !text || agentId) return [];
      return [
        {
          ...base(makeEventId(sessionId, 'plan', 'hook', 'created', id, run)),
          kind: 'plan.updated',
          mode: 'merge',
          // The hook can be read after the record of how the task went on.
          items: [{ id, text, status: 'pending', statusKnown: false }],
        },
      ];
    }
    case 'TaskCompleted': {
      const id = asString(p.task_id);
      if (!id || agentId) return [];
      return [
        {
          ...base(makeEventId(sessionId, 'plan', 'hook', 'completed', id, run)),
          kind: 'plan.updated',
          mode: 'merge',
          items: [{ id, text: asString(p.task_subject) ?? '', status: 'completed' }],
        },
      ];
    }
    case 'Stop': {
      if (!turnId) return [];
      const last = asString(p.last_assistant_message);
      return [
        {
          ...base(makeEventId(sessionId, 'turn', turnId, 'end', 'hook', run)),
          kind: 'turn.ended',
          outcome: 'completed',
          lastMessage: last ? excerpt(last, 6000, 2000).text : undefined,
        },
      ];
    }
    case 'StopFailure': {
      if (!turnId) return [];
      // What the program showed, which its record tells as well. The rest is only the kind.
      const shown = asString(p.last_assistant_message)?.trim();
      const kind = [asString(p.error), asString(p.error_description)].filter(Boolean).join(': ');
      return [
        {
          ...base(makeEventId(sessionId, 'turn', turnId, 'end', 'hook', run)),
          kind: 'turn.ended',
          outcome: 'failed',
          error: shown ? excerpt(shown, 300, 0).text : kind || 'error',
        },
      ];
    }
    case 'PostCompact': {
      const summary = asString(p.compact_summary);
      return [
        {
          ...base(makeEventId(sessionId, 'compact', 'hook', run)),
          kind: 'compaction',
          trigger: asString(p.trigger),
          summaryExcerpt: summary ? excerpt(summary, 1500, 0).text : undefined,
        },
      ];
    }
    case 'CwdChanged': {
      const cwd = asString(p.new_cwd);
      if (!cwd) return [];
      return [
        { ...base(makeEventId(sessionId, 'session', 'cwd', run)), kind: 'session.updated', cwd },
      ];
    }
    case 'SessionEnd': {
      return [
        {
          ...base(makeEventId(sessionId, 'session', 'end', run)),
          agentId: undefined,
          kind: 'session.ended',
          reason: asString(p.reason),
        },
      ];
    }
    default:
      return [];
  }
}

/** The tool call a hook payload describes, for a result that arrives before its call. */
export function toolCallFromClaudeCodeHook(payload: unknown): HookedCall | undefined {
  const p = asObject(payload);
  const callId = asString(p?.tool_use_id);
  if (!p || !callId || p.tool_input === undefined) return undefined;
  return { callId, input: mapToolInput(asString(p.tool_name) ?? 'tool', p.tool_input).input };
}

export function transcriptPathFromClaudeCodeHook(
  payload: unknown,
):
  | { sessionId: string; path: string; cwd?: string; agentPath?: string; agentId?: string }
  | undefined {
  const p = asObject(payload);
  const providerSessionId = asString(p?.session_id);
  const path = asString(p?.transcript_path);
  if (!p || !providerSessionId || !path) return undefined;
  return {
    sessionId: makeSessionId('claude-code', providerSessionId),
    path,
    cwd: asString(p.cwd),
    agentPath: asString(p.agent_transcript_path),
    agentId: asString(p.agent_id),
  };
}
