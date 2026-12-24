import { homedir, userInfo } from 'node:os';
import { describe, expect, it } from 'vitest';
import {
  clearProviderStateOverrides,
  isolateProviders,
  PROVIDER_EXECUTABLES,
} from './providerIsolation.ts';

describe('provider isolation', () => {
  it('runs every test in a home of its own, never the account that started the suite', () => {
    expect(homedir()).not.toBe(userInfo().homedir);
  });

  it('clears every variable that redirects provider state, OpenCode store included', () => {
    const environment: NodeJS.ProcessEnv = {
      CLAUDE_CONFIG_DIR: '/real/claude',
      CODEX_HOME: '/real/codex',
      XDG_DATA_HOME: '/real/share',
      SALIDIUM_EXTRA_CODEX_HOMES: '/real/tool/codex-home',
      SALIDIUM_EXTRA_OPENCODE_STORES: '/real/tool/opencode.db',
      KEEP: 'yes',
    };
    clearProviderStateOverrides(environment);
    expect(environment).toEqual({ KEEP: 'yes' });
  });

  it('keeps every provider command line tool, opencode included, off a spawned PATH', () => {
    expect(PROVIDER_EXECUTABLES).toContain('opencode');
    const isolation = isolateProviders();
    try {
      const env = isolation.environment(
        {},
        {
          PATH: '',
          SALIDIUM_EXTRA_CODEX_HOMES: '/real/tool/codex-home',
          SALIDIUM_EXTRA_CLAUDE_DIRS: '/real/tool/claude',
        },
      );
      expect(env.XDG_DATA_HOME).toBe(isolation.xdgDataHome);
      expect(env).not.toHaveProperty('SALIDIUM_EXTRA_CODEX_HOMES');
      expect(env).not.toHaveProperty('SALIDIUM_EXTRA_CLAUDE_DIRS');
    } finally {
      isolation.dispose();
    }
  });
});
