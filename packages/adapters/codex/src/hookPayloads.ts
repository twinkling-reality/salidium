import { randomUUID } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import type { HookedCall, HookParseContext } from '@salidium/adapter-kit';
import { asObject, asString, excerpt, inputMark, ofSensitivePatch } from '@salidium/adapter-kit';
import { refusesSensitiveFile, SUPPRESSED } from '@salidium/core';
import {
  type CanonicalEvent,
  type EventSource,
  makeEventId,
  makeSessionId,
  type PlanItem,
  type ToolInput,
} from '@salidium/protocol';
import {
  answersTo,
  codexPlanItemsFromRaw,
  imageView,
  mayPrintOfTyped,
  parseShellFunctionArgs,
  patchChanges,
  patchPaths,
  questionToPerson,
  serverTool,
} from './toolMapping.ts';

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

/** A hook writes the group of a tool before its name (`collaborationwait_agent`), a record beside it. */
const toolOf = (p: Record<string, unknown>): string =>
  (asString(p.tool_name) ?? 'tool').replace(
    /^(?:multi_agent_v\d+(?=[a-z])|collaboration(?=[a-z]+_(?:agents?|task|message)$))/,
    '',
  );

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
  const toolName = toolOf(p);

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
          withheld: mapped.withheld,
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
        // Only the record tells what was typed into a program while it ran, and it can come later.
        const isHidden = mayPrintOfTyped(mapped.input.command, text);
        const ex = excerpt(isHidden ? SUPPRESSED : text);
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
        const whole = (path: string) =>
          isAbsolute(path) ? path : join(asString(p.cwd) ?? '', path);
        const toolInput = asObject(p.tool_input);
        const patch = patchChanges(
          asString(toolInput?.command) ?? asString(toolInput?.patch) ?? '',
        );
        const text =
          typeof response === 'string' ? response : (asString(asObject(response)?.output) ?? '');
        // The first line says how it went. The names of the changed files follow it.
        const said = text.trimStart().split('\n')[0] ?? '';
        const applied =
          asObject(response)?.isError === true
            ? false
            : /^(?:Success\b|Exit code: 0\b)/.test(said) ||
              !/^(?:(?:apply_patch|patch)\s+)?(?:verification\s+)?(?:failed|error|rejected)\b|^(?:could not|unable to)\s+apply\b|^Exit code:/i.test(
                said,
              );
        const errorWithheld =
          !applied && (mapped.withheld !== undefined || refusesSensitiveFile(text))
            ? text
            : undefined;
        const withheld = [mapped.withheld, errorWithheld].filter(Boolean).join('\n') || undefined;
        return [
          {
            ...base(resultId),
            kind: 'tool.completed',
            callId,
            toolName,
            result: {
              kind: 'fileChanges',
              changes: patch.map(({ path, movedFrom, ...change }) => ({
                ...change,
                path: whole(path),
                ...(movedFrom ? { movedFrom: whole(movedFrom) } : {}),
                applied,
              })),
            },
            isError: !applied,
            withheld,
          },
        ];
      }
      const printed =
        typeof response === 'string'
          ? response
          : response === undefined
            ? ''
            : JSON.stringify(response);
      const { text, secrets } =
        mapped.input.kind === 'question' ? answersTo(p.tool_input, printed) : { text: printed };
      const isError = asObject(response)?.isError === true;
      return [
        {
          ...base(resultId),
          kind: 'tool.completed',
          callId,
          toolName,
          result: { kind: 'generic', excerpt: text ? excerpt(text, 600, 200).text : undefined },
          isError,
          secrets,
        },
      ];
    }
    case 'PermissionRequest': {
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
): { input: ToolInput; title: string; withheld?: string | undefined } {
  const input = asObject(rawInput) ?? {};
  if (
    toolName === 'Bash' ||
    toolName === 'shell' ||
    toolName === 'exec_command' ||
    toolName === 'shell_command'
  ) {
    const command = parseShellFunctionArgs(input);
    return {
      input: { kind: 'command', command, cwd: asString(input.workdir) ?? asString(input.cwd) },
      title: `Run: ${excerpt(command.split('\n')[0] ?? '', 120, 0).text}`,
    };
  }
  if (toolName === 'apply_patch' || toolName === 'Edit' || toolName === 'Write') {
    const patch = asString(input.command) ?? asString(input.patch) ?? '';
    const paths = patchPaths(patch);
    const first = paths[0] ?? asString(input.file_path) ?? 'files';
    return {
      input: { kind: 'fileEdit', path: first },
      title: `Edit ${paths.length <= 1 ? first : `${paths.length} files`}`,
      withheld: ofSensitivePatch(patch),
    };
  }
  if (toolName === 'update_plan') return { input: { kind: 'plan' }, title: 'Update plan' };
  if (toolName === 'spawn_agent' || toolName === 'Agent')
    return {
      input: { kind: 'subagent', description: asString(input.task_name) },
      title: `Delegate: ${asString(input.task_name) ?? 'agent'}`,
    };
  if (toolName === 'view_image') return imageView(asString(input.path) ?? '');
  if (toolName === 'request_user_input') return questionToPerson(input);
  const mcp = /^mcp__(.+?)__(.+)$/.exec(toolName);
  if (mcp) return serverTool(mcp[1] ?? '', mcp[2] ?? '', input);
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
  return { callId, input: mapCodexToolInput(toolOf(p), p.tool_input).input };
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
