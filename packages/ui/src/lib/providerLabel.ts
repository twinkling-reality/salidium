import type { IconName } from '../components/Icon.tsx';
import { cleanModelLabel } from './sessionHygiene.ts';

export type ProviderKey = 'claude-code' | 'codex' | 'opencode' | 'ollama' | 'other';

export type SurfaceKey =
  | 'claude-desktop'
  | 'codex-desktop'
  | 'antigravity'
  | 'vscode'
  | 'cursor'
  | 'zed'
  | 'ide'
  | 'desktop'
  | 'sdk'
  | 'cli'
  | 'other';

export interface EntrypointMeta {
  key: SurfaceKey;
  label: string;
  icon: IconName;
  tintRole: 'provider' | 'surface' | 'neutral';
}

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

/** Compact model identifier for sidebar rows (strips date suffixes and redundant prefixes). */
export function shortModelLabel(model: string | undefined): string | undefined {
  const cleaned = cleanModelLabel(model);
  if (!cleaned) return undefined;
  return cleaned.replace(/-\d{8}$/, '').replace(/^claude-/, '');
}

function humanizeSurface(raw: string): string {
  const words = raw.trim().replace(/[_-]+/g, ' ').split(/\s+/).filter(Boolean);
  if (words.length === 0) return raw;
  return words
    .map((word, index) =>
      index === 0 ? word.charAt(0).toUpperCase() + word.slice(1).toLowerCase() : word.toLowerCase(),
    )
    .join(' ');
}

/** Maps a recorded entrypoint/originator to a concise label, surface icon, and semantic tint role. */
export function entrypointMeta(entrypoint: string | undefined): EntrypointMeta | undefined {
  if (!entrypoint) return undefined;
  const lower = entrypoint.trim().toLowerCase();
  if (!lower) return undefined;
  if (lower === 'cli' || lower === 'codex_cli_rs' || lower === 'terminal') {
    return { key: 'cli', label: 'CLI', icon: 'terminal', tintRole: 'neutral' };
  }
  if (
    lower === 'claude-desktop' ||
    lower === 'claude_desktop' ||
    lower === 'claude desktop' ||
    lower.includes('claude-desktop') ||
    lower.includes('claude_desktop')
  ) {
    return {
      key: 'claude-desktop',
      label: 'Claude Desktop',
      icon: 'ide',
      tintRole: 'provider',
    };
  }
  if (
    lower === 'codex-desktop' ||
    lower === 'codex_desktop' ||
    lower === 'codex-app' ||
    lower.includes('codex-desktop')
  ) {
    return {
      key: 'codex-desktop',
      label: 'Codex Desktop',
      icon: 'ide',
      tintRole: 'provider',
    };
  }
  if (lower.includes('antigravity')) {
    return { key: 'antigravity', label: 'Antigravity', icon: 'ide', tintRole: 'surface' };
  }
  if (lower.includes('vscode') || lower === 'vs-code') {
    return { key: 'vscode', label: 'VS Code', icon: 'ide', tintRole: 'surface' };
  }
  if (lower.includes('cursor')) {
    return { key: 'cursor', label: 'Cursor', icon: 'ide', tintRole: 'surface' };
  }
  if (lower.includes('zed')) {
    return { key: 'zed', label: 'Zed', icon: 'ide', tintRole: 'surface' };
  }
  if (lower === 'ide') {
    return { key: 'ide', label: 'IDE', icon: 'ide', tintRole: 'surface' };
  }
  if (lower === 'desktop' || lower === 'app') {
    return { key: 'desktop', label: 'Desktop', icon: 'ide', tintRole: 'provider' };
  }
  if (lower.startsWith('sdk')) {
    return { key: 'sdk', label: 'SDK', icon: 'opencode', tintRole: 'surface' };
  }
  const isIde = /ide|code|edit|desktop|gui|window/i.test(lower);
  return {
    key: 'other',
    label: humanizeSurface(entrypoint),
    icon: isIde ? 'ide' : 'terminal',
    tintRole: isIde ? 'surface' : 'neutral',
  };
}
