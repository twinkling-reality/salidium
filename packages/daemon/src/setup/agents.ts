import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { resolveTrustedExecutable } from '@salidium/adapter-kit';
import type { SetupChoices } from '@salidium/protocol';
import type { HookConfigurationInspection } from '../ingest/hookConfiguration.ts';

const PROGRAMS = { 'claude-code': 'claude', codex: 'codex' } as const;

/** The agents that can report as they work, and whether each was ever on this computer. */
export function agentsThatReport(
  inspections: readonly HookConfigurationInspection[],
  userHome: string,
  platform: NodeJS.Platform = process.platform,
): SetupChoices['agents'] {
  // The hooks are shell scripts, so on Windows sessions are only read.
  if (platform === 'win32') return [];
  return inspections.map(({ provider, settingsPath }) => ({
    id: provider,
    found:
      existsSync(dirname(settingsPath)) ||
      resolveTrustedExecutable(PROGRAMS[provider]) !== undefined,
    settingsPath: settingsPath.startsWith(`${userHome}/`)
      ? `~${settingsPath.slice(userHome.length)}`
      : settingsPath,
  }));
}
