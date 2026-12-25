import { describe, expect, it } from 'vitest';
import { providerIcon, providerKey, providerLabel } from './providerLabel.ts';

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
});
