import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { unknownInstallerOption } from '../commandHelp.ts';
import {
  installMcpClientConfigs,
  type McpClientTarget,
  runMcpInstallCommand,
} from './mcpInstall.ts';

let base: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'mcp-removal-')));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const quiet = { out: () => {}, err: () => {} };

describe('a server named salidium that is not the one Salidium adds', () => {
  const json = (server: object) => JSON.stringify({ mcpServers: { salidium: server } });
  const url = { url: 'https://mcp.example.test/salidium' };
  const other = { command: '/opt/team/wrapper', args: ['--profile', 'work'] };
  const files: Array<[string, McpClientTarget, string, string]> = [
    ['at a url', 'claude-code', '.claude.json', json(url)],
    ['at a url', 'cursor', join('.cursor', 'mcp.json'), json(url)],
    [
      'at a url',
      'codex',
      join('.codex', 'config.toml'),
      '[mcp_servers.salidium]\nurl = "https://mcp.example.test/salidium"\n',
    ],
    ['with a command of its own', 'cursor', join('.cursor', 'mcp.json'), json(other)],
  ];

  it.each(files)('%s is not taken out of %s', (_, target, file, text) => {
    mkdirSync(dirname(join(base, file)), { recursive: true });
    writeFileSync(join(base, file), text);
    const options = { baseDir: base, targets: [target], dryRun: true };
    const [entry] = installMcpClientConfigs({ ...options, uninstall: true }).entries;
    expect(entry?.status).not.toBe('would-remove');
  });
});

describe('an option that is written a little differently', () => {
  it.each(['--dry-run=true', '--dry-run=1'])('%s does not write', (option) => {
    const words = ['mcp', 'install', 'cursor', option, `--config-dir=${base}`];
    if (unknownInstallerOption(words) === undefined) runMcpInstallCommand(words, { io: quiet });
    expect(readdirSync(base)).toEqual([]);
  });

  it('stops salidium hook install, which writes to git hooks and agent settings', () => {
    expect(unknownInstallerOption(['hook', 'install', 'claude-code', '--dry-rn'])).toBe('--dry-rn');
  });
});
