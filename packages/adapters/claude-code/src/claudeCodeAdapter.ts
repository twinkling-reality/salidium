import { realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  asObject,
  asString,
  expandSourceList,
  type HookParseContext,
  PROVIDER_ADAPTER_CONTRACT_VERSION,
  type ProviderAdapter,
  type ProviderDescriptor,
  type RecordParserContext,
  type SessionFileMatch,
} from '@salidium/adapter-kit';
import { inFolder } from '@salidium/core';
import { makeSessionId } from '@salidium/protocol';
import {
  CLAUDE_CODE_HOOK_EVENT_BUDGET,
  parseClaudeCodeHookPayload,
  toolCallFromClaudeCodeHook,
  transcriptPathFromClaudeCodeHook,
} from './hookPayloads.ts';
import { ClaudeCodeTranscriptParser } from './transcriptParser.ts';

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
/** ~/.claude/projects/<slug>/<sessionId>.jsonl */
const MAIN_FILE = new RegExp(`/projects/[^/]+/(${UUID})\\.jsonl$`);
/** ~/.claude/projects/<slug>/<sessionId>/subagents/(workflows/<wf>/)?agent-<agentId>.jsonl */
const SUBAGENT_FILE = new RegExp(
  `/projects/[^/]+/(${UUID})/subagents/(?:[^/]+/)*agent-([0-9a-z]+)\\.jsonl$`,
);
const SESSION_FILE_NAME = new RegExp(`/(?:${UUID}|agent-[0-9a-z]+)\\.jsonl$`);
const EXTRA_MAIN_REL = new RegExp(`^(?:[^/]+/)?(${UUID})\\.jsonl$`);
const EXTRA_SUBAGENT_REL = new RegExp(
  `^(?:[^/]+/)?(${UUID})/subagents/(?:[^/]+/)*agent-([0-9a-z]+)\\.jsonl$`,
);

/**
 * Claude configuration folders read beside the person's own, for tools that run Claude Code with
 * one of their own. Each entry is a folder like `~/.claude`, or its `projects` folder, in the form
 * the other two settings use. See `expandSourceList`.
 */
export const CLAUDE_EXTRA_DIRS_ENV = 'SALIDIUM_EXTRA_CLAUDE_DIRS';

export function extraClaudeDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  return expandSourceList(env[CLAUDE_EXTRA_DIRS_ENV], 'directory');
}

/** Where Claude Code keeps settings and sessions. It takes an empty variable for none, so we do. */
export function claudeCodeConfigDir(home: string, env: NodeJS.ProcessEnv = process.env): string {
  return env.CLAUDE_CONFIG_DIR || join(home, '.claude');
}

/** Where the shell is, as a hook says. */
const folderIn = (payload: unknown) => asString(asObject(payload)?.cwd);

function canonicalPath(path: string): string {
  try {
    return realpathSync(path).replaceAll('\\', '/');
  } catch {
    const parent = dirname(path);
    if (parent === path) return path.replaceAll('\\', '/');
    return `${canonicalPath(parent).replace(/\/+$/, '')}/${basename(path)}`;
  }
}

export const claudeCodeAdapter: ProviderAdapter = {
  id: 'claude-code',
  sessionRoots(home: string): string[] {
    const roots = new Set<string>([join(claudeCodeConfigDir(home), 'projects')]);
    for (const extraDir of extraClaudeDirs()) {
      const trimmed = extraDir.replace(/[/\\]+$/, '');
      if (!trimmed) continue;
      if (!/(?:^|[/\\])projects$/.test(trimmed)) {
        roots.add(join(trimmed, 'projects'));
      }
      roots.add(trimmed);
    }
    return [...roots];
  },
  matchSessionFile(path: string): SessionFileMatch | undefined {
    const normalizedPath = path.replaceAll('\\', '/');
    const main = MAIN_FILE.exec(normalizedPath);
    if (main?.[1])
      return { sessionId: makeSessionId('claude-code', main[1]), providerSessionId: main[1] };
    const sub = SUBAGENT_FILE.exec(normalizedPath);
    if (sub?.[1] && sub[2])
      return {
        sessionId: makeSessionId('claude-code', sub[1]),
        providerSessionId: sub[1],
        agentId: sub[2],
      };
    if (!SESSION_FILE_NAME.test(normalizedPath)) return undefined;
    const extras = extraClaudeDirs();
    if (extras.length === 0) return undefined;
    const canonicalFile = canonicalPath(path).replace(/\/+$/, '');
    for (const extraDir of extras) {
      const prefix = extraDir.replaceAll('\\', '/').replace(/\/+$/, '');
      const canonicalPrefix = canonicalPath(extraDir).replace(/\/+$/, '');
      const rel =
        prefix && normalizedPath.startsWith(`${prefix}/`)
          ? normalizedPath.slice(prefix.length + 1)
          : canonicalPrefix && canonicalFile.startsWith(`${canonicalPrefix}/`)
            ? canonicalFile.slice(canonicalPrefix.length + 1)
            : undefined;
      if (rel === undefined) continue;
      const extraMain = EXTRA_MAIN_REL.exec(rel);
      if (extraMain?.[1]) {
        return {
          sessionId: makeSessionId('claude-code', extraMain[1]),
          providerSessionId: extraMain[1],
        };
      }
      const extraSub = EXTRA_SUBAGENT_REL.exec(rel);
      if (extraSub?.[1] && extraSub[2]) {
        return {
          sessionId: makeSessionId('claude-code', extraSub[1]),
          providerSessionId: extraSub[1],
          agentId: extraSub[2],
        };
      }
    }
    return undefined;
  },
  createRecordParser(ctx: RecordParserContext) {
    return new ClaudeCodeTranscriptParser(ctx);
  },
  parseHookPayload(payload: unknown, ctx: HookParseContext) {
    const folder = folderIn(payload);
    const events = inFolder(folder, () => parseClaudeCodeHookPayload(payload, ctx));
    return events.map((event) => ({ ...event, folder }));
  },
  toolCallFromHook(payload: unknown) {
    return inFolder(folderIn(payload), () => toolCallFromClaudeCodeHook(payload));
  },
  transcriptPathFromHook(payload: unknown) {
    return transcriptPathFromClaudeCodeHook(payload);
  },
};

export const claudeCodeProvider = {
  contractVersion: PROVIDER_ADAPTER_CONTRACT_VERSION,
  displayName: 'Claude Code',
  hookEventBudget: CLAUDE_CODE_HOOK_EVENT_BUDGET,
  adapter: claudeCodeAdapter,
} satisfies ProviderDescriptor;
