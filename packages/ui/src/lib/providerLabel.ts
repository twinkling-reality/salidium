import type { IconName } from '../components/Icon.tsx';

export type ProviderKey = 'claude-code' | 'codex' | 'opencode' | 'ollama' | 'other';

/** Stable semantic provider identifier for `[data-provider]` styling across the workspace. */
export function providerKey(provider: string | undefined): ProviderKey {
  if (!provider) return 'other';
  const lower = provider.trim().toLowerCase();
  if (lower === 'claude-code' || lower === 'claude') return 'claude-code';
  if (lower === 'codex') return 'codex';
  if (lower === 'salidium/opencode' || lower.includes('opencode')) return 'opencode';
  if (lower === 'ollama') return 'ollama';
  return 'other';
}

/** Human names for the built-ins; extension ids remain truthful instead of being called Codex. */
export function providerLabel(provider: string): string {
  if (provider === 'claude-code') return 'Claude Code';
  if (provider === 'codex') return 'Codex';
  if (provider === 'salidium/opencode') return 'OpenCode';
  if (provider === 'ollama') return 'Ollama';
  return provider;
}

/** Monochrome 16px geometric vector glyph for the provider. */
export function providerIcon(provider: string): IconName {
  const key = providerKey(provider);
  if (key === 'claude-code') return 'claude';
  if (key === 'codex') return 'codex';
  if (key === 'opencode') return 'opencode';
  if (key === 'ollama') return 'model';
  return 'terminal';
}
