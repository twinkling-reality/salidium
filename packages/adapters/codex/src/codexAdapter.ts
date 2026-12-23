import { join } from 'node:path';
import {
  type HookParseContext,
  PROVIDER_ADAPTER_CONTRACT_VERSION,
  type ProviderAdapter,
  type ProviderDescriptor,
  type RecordParserContext,
  type SessionFileMatch,
} from '@salidium/adapter-kit';
import { makeSessionId } from '@salidium/protocol';
import {
  CODEX_HOOK_EVENT_BUDGET,
  parseCodexHookPayload,
  transcriptPathFromCodexHook,
} from './hookPayloads.ts';
import { CodexRolloutParser } from './rolloutParser.ts';

/** ~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<threadId>.jsonl or ~/.codex/archived_sessions/rollout-…jsonl */
const ROLLOUT =
  /\/(?:sessions\/\d{4}\/\d{2}\/\d{2}|archived_sessions)\/rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-([0-9a-f-]{36})\.jsonl$/;
/** Rollout file inside an explicitly configured SALIDIUM_EXTRA_CODEX_HOMES directory (e.g. direct sessions or flat dir). */
const ROLLOUT_FILE =
  /\/rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/;

export function parseExtraCodexHomes(raw = process.env.SALIDIUM_EXTRA_CODEX_HOMES): string[] {
  if (!raw) return [];
  return raw
    .split(/[:,]/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
}

export const codexAdapter: ProviderAdapter = {
  id: 'codex',
  sessionRoots(home: string): string[] {
    const codexHome = process.env.CODEX_HOME ?? join(home, '.codex');
    const roots = new Set<string>([
      join(codexHome, 'sessions'),
      join(codexHome, 'archived_sessions'),
    ]);
    for (const extraHome of parseExtraCodexHomes()) {
      roots.add(join(extraHome, 'sessions'));
      roots.add(join(extraHome, 'archived_sessions'));
      roots.add(extraHome);
    }
    return [...roots];
  },
  matchSessionFile(path: string): SessionFileMatch | undefined {
    const normalizedPath = path.replaceAll('\\', '/');
    const m = ROLLOUT.exec(normalizedPath);
    if (m?.[1]) {
      return { sessionId: makeSessionId('codex', m[1]), providerSessionId: m[1] };
    }
    const extraMatch = ROLLOUT_FILE.exec(normalizedPath);
    if (extraMatch?.[1]) {
      const inExtraHome = parseExtraCodexHomes().some((extraHome) => {
        const prefix = extraHome.replaceAll('\\', '/').replace(/\/+$/, '');
        return prefix.length > 0 && normalizedPath.startsWith(`${prefix}/`);
      });
      if (inExtraHome) {
        return {
          sessionId: makeSessionId('codex', extraMatch[1]),
          providerSessionId: extraMatch[1],
        };
      }
    }
    return undefined;
  },
  createRecordParser(ctx: RecordParserContext) {
    return new CodexRolloutParser(ctx);
  },
  parseHookPayload(payload: unknown, ctx: HookParseContext) {
    return parseCodexHookPayload(payload, ctx);
  },
  transcriptPathFromHook(payload: unknown) {
    return transcriptPathFromCodexHook(payload);
  },
};

export const codexProvider = {
  contractVersion: PROVIDER_ADAPTER_CONTRACT_VERSION,
  displayName: 'Codex',
  hookEventBudget: CODEX_HOOK_EVENT_BUDGET,
  adapter: codexAdapter,
} satisfies ProviderDescriptor;
