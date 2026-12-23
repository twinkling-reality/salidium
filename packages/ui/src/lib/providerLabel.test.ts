import { describe, expect, it } from 'vitest';
import { entrypointMeta, providerIcon, providerKey, providerLabel } from './providerLabel.ts';

describe('providerLabel', () => {
  it('names built-ins and leaves extension ids intact', () => {
    expect(providerLabel('claude-code')).toBe('Claude Code');
    expect(providerLabel('codex')).toBe('Codex');
    expect(providerLabel('salidium/opencode')).toBe('OpenCode');
    expect(providerLabel('example.com/acme-agent')).toBe('example.com/acme-agent');
  });

  it('resolves stable semantic provider keys and icons', () => {
    expect(providerKey('claude-code')).toBe('claude-code');
    expect(providerKey('codex')).toBe('codex');
    expect(providerKey('salidium/opencode')).toBe('opencode');
    expect(providerKey('ollama')).toBe('ollama');
    expect(providerKey('custom-agent')).toBe('other');

    expect(providerIcon('claude-code')).toBe('claude');
    expect(providerIcon('codex')).toBe('codex');
    expect(providerIcon('salidium/opencode')).toBe('opencode');
  });

  it('maps claude-desktop, codex-desktop, and IDE surfaces cleanly with tint roles', () => {
    expect(entrypointMeta('claude-desktop')).toEqual({
      key: 'claude-desktop',
      label: 'Claude Desktop',
      icon: 'ide',
      tintRole: 'provider',
    });
    expect(entrypointMeta('codex-desktop')).toEqual({
      key: 'codex-desktop',
      label: 'Codex Desktop',
      icon: 'ide',
      tintRole: 'provider',
    });
    expect(entrypointMeta('antigravity')).toEqual({
      key: 'antigravity',
      label: 'Antigravity',
      icon: 'ide',
      tintRole: 'surface',
    });
    expect(entrypointMeta('vscode')).toEqual({
      key: 'vscode',
      label: 'VS Code',
      icon: 'ide',
      tintRole: 'surface',
    });
    expect(entrypointMeta('sdk-v2')).toEqual({
      key: 'sdk',
      label: 'SDK',
      icon: 'opencode',
      tintRole: 'surface',
    });
  });
});
