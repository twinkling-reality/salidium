import { randomUUID } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import type { HookedCall, HookParseContext } from '@salidium/adapter-kit';
import {
  asObject,
  asString,
  excerpt,
  inputMark,
  pathArgumentMetadata,
} from '@salidium/adapter-kit';
import { givesSensitiveCommand, SUPPRESSED } from '@salidium/core';
import {
  type CanonicalEvent,
  type EventSource,
  makeEventId,
  makeSessionId,
  type PlanItem,
  type ToolInput,
} from '@salidium/protocol';
import { codexPlanItemsFromRaw, patchPaths } from './toolMapping.ts';

/** Codex hook events Salidium subscribes to (config in ~/.codex/hooks.json). */
export const CODEX_HOOK_EVENTS = [
  'SessionStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'PermissionRequest',
  'SubagentStart',
  'SubagentStop',
  'Stop',
  'PostCompact',
  'SessionEnd',
] as const;

export const CODEX_HOOK_EVENT_BUDGET = {
  expectedPerTurn: { fixed: 2, perToolCall: 2 },
  events: CODEX_HOOK_EVENTS.map((name) => ({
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
 * Codex hooks use the Claude Code wire shape (session_id, transcript_path, cwd, hook_event_name,
 * tool_name, tool_input, tool_response, tool_use_id, last_assistant_message) plus `model` and
 * `turn_id`. Tool names differ: shell/exec match as `Bash`, patches as `apply_patch`, MCP as
 * `mcp__server__tool`, plus local tools like `update_plan`.
 */
export function parseCodexHookPayload(payload: unknown, ctx: HookParseContext): CanonicalEvent[] {
  const p = asObject(payload);
  if (!p) return [];
  const providerSessionId = asString(p.session_id);
  const eventName = asString(p.hook_event_name);
  if (!providerSessionId || !eventName) return [];
  const sessionId = makeSessionId('codex', providerSessionId);
  const ts = ctx.receivedAt;
  const agentId = asString(p.agent_id);
  const turnId = asString(p.turn_id);
  const source: EventSource = { provider: 'codex', channel: 'hook' };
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
    case 'SessionStart':
      return [
        {
          ...base(makeEventId(sessionId, 'session', 'start', asString(p.source) ?? 'startup', run)),
          agentId: undefined,
          kind: 'session.started',
          cwd: asString(p.cwd) ?? '',
          model: asString(p.model),
          reason: asString(p.source),
          transcriptPath: asString(p.transcript_path) ?? undefined,
        },
      ];
    case 'UserPromptSubmit': {
      // The task that the agent gave a helper is no request of the person.
      if (agentId) return [];
      const prompt = asString(p.prompt) ?? '';
      const id = turnId ?? `h${run}`;
      const ex = excerpt(prompt, 4000, 1000);
      return [
        {
          // What the person adds while the agent works comes under the same turn.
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
      const toolName = asString(p.tool_name) ?? 'tool';
      if (!callId) return [];
      const mapped = mapCodexToolInput(toolName, p.tool_input);
      const events: CanonicalEvent[] = [
        {
          ...base(makeEventId(sessionId, 'tool', callId, 'call', 'hook')),
          kind: 'tool.called',
          callId,
          toolName,
          input: mapped.input,
          title: mapped.title,
          inputMark: markOf(p.tool_input),
        },
      ];
      const plan = planFromToolInput(toolName, p.tool_input);
      if (plan)
        events.push({
          ...base(makeEventId(sessionId, 'plan', callId)),
          kind: 'plan.updated',
          mode: 'replace',
          items: plan.items,
          explanation: plan.explanation,
        });
      return events;
    }
    case 'PostToolUse': {
      const callId = asString(p.tool_use_id);
      const toolName = asString(p.tool_name) ?? 'tool';
      if (!callId) return [];
      const mapped = mapCodexToolInput(toolName, p.tool_input);
      const response = p.tool_response;
      // Hook results are lower fidelity than the rollout's (no exit code, no diff hunks), so
      // they get their own id: the rollout's `tool:<callId>:result` is stored alongside and can
      // upgrade this provisional result. So do calls, prompts and turn ends: the rollout's record
      // names the line it stands on.
      const resultId = makeEventId(sessionId, 'tool', callId, 'result', 'hook');
      if (mapped.input.kind === 'command') {
        const text =
          typeof response === 'string'
            ? response
            : response === undefined
              ? ''
              : JSON.stringify(response);
        const ex = excerpt(text);
        const failed = /command timed out/i.test(text.slice(0, 200));
        return [
          {
            ...base(resultId),
            kind: 'tool.completed',
            callId,
            toolName,
            result: {
              kind: 'command',
              exit: { observation: 'unknown' },
              outputExcerpt: ex.text,
              outputChars: text.length,
              truncated: ex.truncated,
              timedOut: failed || undefined,
            },
            isError: false,
          },
        ];
      }
      if (mapped.input.kind === 'fileEdit') {
        // The rollout names the same files by their whole paths.
        const paths = patchPaths(asString(asObject(p.tool_input)?.command) ?? '').map((path) =>
          isAbsolute(path) ? path : join(asString(p.cwd) ?? '', path),
        );
        const text = typeof response === 'string' ? response : '';
        // The first line says how it went. The names of the changed files follow it.
        const said = text.trimStart().split('\n')[0] ?? '';
        const applied =
          /^(?:Success\b|Exit code: 0\b)/.test(said) ||
          !/failed|error|rejected|^Exit code:/i.test(said);
        return [
          {
            ...base(resultId),
            kind: 'tool.completed',
            callId,
            toolName,
            result: {
              kind: 'fileChanges',
              changes: paths.map((path) => ({
                path,
                change: 'update' as const,
                linesAdded: 0,
                linesRemoved: 0,
                applied,
              })),
            },
            isError: !applied,
          },
        ];
      }
      const text =
        typeof response === 'string'
          ? response
          : response === undefined
            ? ''
            : JSON.stringify(response);
      const isError = asObject(response)?.isError === true;
      return [
        {
          ...base(resultId),
          kind: 'tool.completed',
          callId,
          toolName,
          result: { kind: 'generic', excerpt: text ? excerpt(text, 600, 200).text : undefined },
          isError,
        },
      ];
    }
    case 'PermissionRequest': {
      const toolName = asString(p.tool_name) ?? 'tool';
      const mapped = mapCodexToolInput(toolName, p.tool_input);
      return [
        {
          ...base(makeEventId(sessionId, 'perm', run)),
          kind: 'permission.requested',
          toolName,
          summary: mapped.title,
          inputMark: markOf(p.tool_input),
          ...(mapped.input.kind === 'command' ? { command: mapped.input.command } : {}),
        },
      ];
    }
    case 'SubagentStart':
      return agentId
        ? [
            {
              ...base(makeEventId(sessionId, 'subagent', agentId, 'start', 'hook', run)),
              agentId: undefined,
              kind: 'subagent.started',
              subagentId: agentId,
              agentType: asString(p.agent_type),
            },
          ]
        : [];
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
    case 'PostCompact':
      return [
        {
          ...base(makeEventId(sessionId, 'compact', 'hook', run)),
          kind: 'compaction',
          trigger: asString(p.trigger),
        },
      ];
    case 'SessionEnd':
      return [
        {
          ...base(makeEventId(sessionId, 'session', 'end', run)),
          agentId: undefined,
          kind: 'session.ended',
          reason: asString(p.reason),
        },
      ];
    default:
      return [];
  }
}

export function mapCodexToolInput(
  toolName: string,
  rawInput: unknown,
): { input: ToolInput; title: string } {
  const input = asObject(rawInput) ?? {};
  if (
    toolName === 'Bash' ||
    toolName === 'shell' ||
    toolName === 'exec_command' ||
    toolName === 'shell_command'
  ) {
    const command = asString(input.command) ?? asString(input.cmd) ?? '';
    return {
      input: { kind: 'command', command, cwd: asString(input.workdir) },
      title: `Run: ${excerpt(command.split('\n')[0] ?? '', 120, 0).text}`,
    };
  }
  if (toolName === 'apply_patch' || toolName === 'Edit' || toolName === 'Write') {
    const paths = patchPaths(asString(input.command) ?? asString(input.patch) ?? '');
    const first = paths[0] ?? asString(input.file_path) ?? 'files';
    return {
      input: { kind: 'fileEdit', path: first },
      title: `Edit ${paths.length <= 1 ? first : `${paths.length} files`}`,
    };
  }
  if (toolName === 'update_plan') return { input: { kind: 'plan' }, title: 'Update plan' };
  if (toolName === 'spawn_agent' || toolName === 'Agent')
    return {
      input: { kind: 'subagent', description: asString(input.task_name) },
      title: `Delegate: ${asString(input.task_name) ?? 'agent'}`,
    };
  if (toolName === 'view_image')
    return {
      input: { kind: 'fileRead', path: asString(input.path) ?? '' },
      title: `View ${asString(input.path) ?? ''}`,
    };
  const mcp = /^mcp__(.+?)__(.+)$/.exec(toolName);
  if (mcp) {
    const pathMetadata = pathArgumentMetadata(input);
    return {
      input: {
        kind: 'mcp',
        server: mcp[1] ?? '',
        tool: mcp[2] ?? '',
        pathArgs: pathMetadata.paths.length ? pathMetadata.paths : undefined,
        pathArgsTruncated: pathMetadata.truncated || undefined,
        pathArgsUndecodable: pathMetadata.undecodable || undefined,
        argsExcerpt: givesSensitiveCommand(input)
          ? SUPPRESSED
          : excerpt(JSON.stringify(input), 300, 0).text,
      },
      title: `${mcp[1]}: ${mcp[2]}`,
    };
  }
  return { input: { kind: 'other', summary: toolName }, title: toolName };
}

/** A request adds to the input of its call the reason that the agent gives. */
const markOf = (input: unknown) => inputMark({ ...asObject(input), description: undefined });

function planFromToolInput(
  toolName: string,
  rawInput: unknown,
): { items: PlanItem[]; explanation?: string } | undefined {
  if (toolName !== 'update_plan') return undefined;
  const input = asObject(rawInput) ?? {};
  const items = codexPlanItemsFromRaw(input.plan);
  return items.length ? { items, explanation: asString(input.explanation) } : undefined;
}

/** The tool call a hook payload describes, for a result that arrives before its call. */
export function toolCallFromCodexHook(payload: unknown): HookedCall | undefined {
  const p = asObject(payload);
  const callId = asString(p?.tool_use_id);
  if (!p || !callId || p.tool_input === undefined) return undefined;
  return { callId, input: mapCodexToolInput(asString(p.tool_name) ?? 'tool', p.tool_input).input };
}

export function transcriptPathFromCodexHook(
  payload: unknown,
): { sessionId: string; path: string; cwd?: string } | undefined {
  const p = asObject(payload);
  const providerSessionId = asString(p?.session_id);
  const path = asString(p?.transcript_path);
  if (!p || !providerSessionId || !path) return undefined;
  return { sessionId: makeSessionId('codex', providerSessionId), path, cwd: asString(p.cwd) };
}
