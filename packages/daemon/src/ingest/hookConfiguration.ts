import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  buildClaudeCodeHooks,
  isSalidiumHook as isClaudeSalidiumHook,
} from '@salidium/adapter-claude-code';
import { buildCodexHooks, isSalidiumHook as isCodexSalidiumHook } from '@salidium/adapter-codex';
import { readProviderSettings, writeProviderSettings } from './providerSettingsFile.ts';

export type BuiltInHookProvider = 'claude-code' | 'codex';
export type HookConfigurationStatus = 'configured' | 'not-configured' | 'partial' | 'invalid';

interface HookGroup {
  matcher?: string;
  hooks: unknown[];
}

export interface HookConfigurationInspection {
  provider: BuiltInHookProvider;
  settingsPath: string;
  status: HookConfigurationStatus;
  events: string[];
  missingEvents: string[];
  issue?: string;
}

export function inspectBuiltInHooks(
  provider: BuiltInHookProvider,
  userHome: string,
  salidiumHome: string,
  env: NodeJS.ProcessEnv = process.env,
): HookConfigurationInspection {
  const path = hookSettingsPath(provider, userHome, env);
  const desired = desiredHooks(provider, salidiumHome);
  const events = Object.keys(desired);
  try {
    const existing = readHookMap(readProviderSettings(path), path);
    const isOurs = hookPredicate(provider);
    const ownedEvents = new Set<string>();
    const missingEvents: string[] = [];
    for (const [event, groups] of Object.entries(existing)) {
      if (groups.some((group) => group.hooks.some(isOurs))) ownedEvents.add(event);
    }
    for (const event of new Set([...Object.keys(existing), ...events])) {
      const current = (existing[event] ?? []).flatMap((group) => group.hooks.filter(isOurs));
      const wanted = (desired[event] ?? []).flatMap((group) => group.hooks);
      if (!isDeepStrictEqual(current, wanted)) missingEvents.push(event);
    }
    const status: HookConfigurationStatus =
      missingEvents.length === 0
        ? 'configured'
        : ownedEvents.size > 0
          ? 'partial'
          : 'not-configured';
    return { provider, settingsPath: path, status, events, missingEvents };
  } catch (error) {
    return {
      provider,
      settingsPath: path,
      status: 'invalid',
      events,
      missingEvents: events,
      issue: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Installs or repairs Salidium-owned hook specs while preserving every unrelated group and setting. */
export function connectBuiltInHooks(
  provider: BuiltInHookProvider,
  userHome: string,
  salidiumHome: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): { changed: boolean; settingsPath: string } {
  if (platform === 'win32') {
    throw new Error(
      'native Windows uses transcript history only; POSIX live hooks were not installed',
    );
  }
  const path = hookSettingsPath(provider, userHome, env);
  const file = readProviderSettings(path);
  const existing = readHookMap(file, path);
  const ours = desiredHooks(provider, salidiumHome);
  const isOurs = hookPredicate(provider);
  const hooks: Record<string, HookGroup[]> = {};
  const events = new Set([...Object.keys(existing), ...Object.keys(ours)]);
  for (const event of events) {
    const kept = (existing[event] ?? [])
      .map((group) => ({ ...group, hooks: group.hooks.filter((hook) => !isOurs(hook)) }))
      .filter((group) => group.hooks.length > 0);
    const merged = [...kept, ...(ours[event] ?? [])];
    if (merged.length > 0) hooks[event] = merged;
  }
  if (isDeepStrictEqual(existing, hooks)) return { changed: false, settingsPath: path };
  writeProviderSettings(path, { ...file, hooks });
  return { changed: true, settingsPath: path };
}

/** Removes only Salidium-owned hook specs and preserves every unrelated group and setting. */
export function disconnectBuiltInHooks(
  provider: BuiltInHookProvider,
  userHome: string,
  env: NodeJS.ProcessEnv = process.env,
): { changed: boolean; settingsPath: string } {
  const path = hookSettingsPath(provider, userHome, env);
  const file = readProviderSettings(path);
  const existing = readHookMap(file, path);
  const isOurs = hookPredicate(provider);
  const hooks: Record<string, HookGroup[]> = {};
  for (const [event, groups] of Object.entries(existing)) {
    const kept = groups
      .map((group) => ({ ...group, hooks: group.hooks.filter((hook) => !isOurs(hook)) }))
      .filter((group) => group.hooks.length > 0);
    if (kept.length > 0) hooks[event] = kept;
  }
  if (isDeepStrictEqual(existing, hooks)) return { changed: false, settingsPath: path };
  writeProviderSettings(path, { ...file, hooks });
  return { changed: true, settingsPath: path };
}

function desiredHooks(
  provider: BuiltInHookProvider,
  salidiumHome: string,
): Record<string, HookGroup[]> {
  const script = join(salidiumHome, 'hooks', 'relay.sh');
  if (/\r|\n/.test(script)) throw new Error('Salidium home path must not contain newlines');
  const command = `SALIDIUM_HOOK=1 '${script.replace(/'/g, `'\\''`)}' ${provider}`;
  return provider === 'claude-code'
    ? buildClaudeCodeHooks(command)
    : buildCodexHooks(command).hooks;
}

function hookSettingsPath(
  provider: BuiltInHookProvider,
  userHome: string,
  env: NodeJS.ProcessEnv,
): string {
  return provider === 'claude-code'
    ? join(env.CLAUDE_CONFIG_DIR ?? join(userHome, '.claude'), 'settings.json')
    : join(env.CODEX_HOME ?? join(userHome, '.codex'), 'hooks.json');
}

function hookPredicate(provider: BuiltInHookProvider): (spec: unknown) => boolean {
  return provider === 'claude-code' ? isClaudeSalidiumHook : isCodexSalidiumHook;
}

function readHookMap(file: Record<string, unknown>, path: string): Record<string, HookGroup[]> {
  if (file.hooks === undefined) return {};
  if (!file.hooks || typeof file.hooks !== 'object' || Array.isArray(file.hooks))
    throw new Error(`${path} has a hooks value that is not an object`);
  const hooks = file.hooks as Record<string, unknown>;
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) throw new Error(`${path} has a non-array ${event} hook group`);
    for (const group of groups) {
      if (!group || typeof group !== 'object' || Array.isArray(group))
        throw new Error(`${path} has an invalid ${event} hook group`);
      if (!Array.isArray((group as { hooks?: unknown }).hooks))
        throw new Error(`${path} has a ${event} hook group without a hooks array`);
    }
  }
  return hooks as Record<string, HookGroup[]>;
}
