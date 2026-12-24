import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { IntegrationContext } from './integrations.ts';
import {
  enableStoreCommand,
  integrationById,
  ProviderIntegrationRegistry,
  providerIntegrations,
  storeIntegrationLines,
  storeIntegrations,
} from './integrations.ts';

const temporaryDirectories: string[] = [];

function temporaryDirectory(): string {
  const path = mkdtempSync(join(tmpdir(), 'salidium-integrations-'));
  temporaryDirectories.push(path);
  return path;
}

function providerCommand(directory: string, name: string): string {
  // Windows resolves bare commands through PATHEXT; an extensionless POSIX shell fixture can
  // never be found there. Use the native installed-command shape so this exercises the same
  // resolver contract on both CI families rather than only making a file that exists.
  const path = join(directory, process.platform === 'win32' ? `${name}.CMD` : name);
  writeFileSync(
    path,
    process.platform === 'win32' ? '@echo off\r\nexit /b 0\r\n' : '#!/bin/sh\nexit 0\n',
  );
  if (process.platform !== 'win32') chmodSync(path, 0o700);
  return path;
}

afterEach(() => {
  for (const path of temporaryDirectories.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe('provider integration boundaries', () => {
  it('rejects duplicate setup descriptors', () => {
    const integration = providerIntegrations[0];
    expect(integration).toBeDefined();
    if (!integration) return;
    const registry = new ProviderIntegrationRegistry([integration]);
    expect(() => registry.register(integration)).toThrow(/already registered/);
  });

  it('ignores project package bins while detecting an absolute native installed command', () => {
    const root = temporaryDirectory();
    const projectBin = join(root, 'project', 'node_modules', '.bin');
    const installedBin = join(root, 'installed', 'bin');
    mkdirSync(projectBin, { recursive: true });
    mkdirSync(installedBin, { recursive: true });
    providerCommand(projectBin, 'claude');
    providerCommand(installedBin, 'claude');
    const claude = providerIntegrations.find((provider) => provider.id === 'claude-code');
    expect(claude).toBeDefined();

    const context: IntegrationContext = {
      userHome: join(root, 'home'),
      salidiumHome: join(root, 'state'),
      env: { PATH: projectBin },
    };
    expect(claude?.detect(context)).toEqual({
      detected: false,
      commandFound: false,
      stateFound: false,
    });
    context.env = { PATH: [projectBin, installedBin].join(delimiter) };
    expect(claude?.detect(context)).toEqual({
      detected: true,
      commandFound: true,
      stateFound: false,
    });
  });

  it('takes an empty CLAUDE_CONFIG_DIR or CODEX_HOME for none, and not for the current folder', () => {
    const userHome = temporaryDirectory();
    const context: IntegrationContext = {
      userHome,
      salidiumHome: join(userHome, '.salidium'),
      env: { PATH: '', CLAUDE_CONFIG_DIR: '', CODEX_HOME: '' },
    };
    for (const [id, folder, settings] of [
      ['claude-code', '.claude', 'settings.json'],
      ['codex', '.codex', 'hooks.json'],
    ] as const) {
      mkdirSync(join(userHome, folder));
      const agent = integrationById(id);
      expect(agent?.detect(context).stateFound, id).toBe(true);
      expect(agent?.inspect(context).settingsPath).toBe(join(userHome, folder, settings));
    }
  });

  it('reports native Windows as history-only instead of a broken live-hook setup', () => {
    const root = temporaryDirectory();
    const codexHome = join(root, '.codex');
    mkdirSync(codexHome, { recursive: true });
    const codex = providerIntegrations.find((provider) => provider.id === 'codex');
    const context: IntegrationContext = {
      userHome: root,
      salidiumHome: join(root, '.salidium'),
      env: { PATH: '', CODEX_HOME: codexHome },
      platform: 'win32',
    };

    expect(codex?.detect(context).detected).toBe(true);
    expect(codex?.liveHooksSupported(context)).toBe(false);
    expect(codex?.validate(context)).toEqual([
      expect.objectContaining({ level: 'info', message: expect.stringMatching(/history-only/) }),
    ]);
    expect(() => codex?.install(context)).toThrow(/history only|history-only/);
  });
});

describe('store integrations', () => {
  it('lists OpenCode from its store alone, off until enabled, and installs nothing', () => {
    const home = temporaryDirectory();
    const xdg = join(home, 'xdg');
    const context: IntegrationContext = {
      userHome: home,
      salidiumHome: join(home, '.salidium'),
      env: { XDG_DATA_HOME: xdg },
    };
    const openCode = storeIntegrations.find(
      (integration) => integration.id === 'salidium/opencode',
    );
    expect(openCode).toMatchObject({ name: 'OpenCode', experimental: true });
    if (!openCode) return;
    expect(openCode.storePath(context)).toBe(join(xdg, 'opencode', 'opencode.db'));
    expect(openCode.detect(context)).toBe(false);
    expect(storeIntegrationLines(context, ['claude-code', 'codex'])).toEqual([
      'OpenCode (experimental) not detected; off',
    ]);

    mkdirSync(join(xdg, 'opencode'), { recursive: true });
    writeFileSync(join(xdg, 'opencode', 'opencode.db'), '');
    expect(storeIntegrationLines(context, ['claude-code', 'codex'])).toEqual([
      'OpenCode (experimental) store found; off. To observe it: npx salidium config set providers.enabled claude-code,codex,salidium/opencode',
    ]);
    expect(storeIntegrationLines(context, ['salidium/opencode'])).toEqual([
      'OpenCode (experimental) observed read only; store found',
    ]);
    expect(enableStoreCommand(openCode, ['salidium/opencode'])).toBe(
      'npx salidium config set providers.enabled salidium/opencode',
    );
  });
});
