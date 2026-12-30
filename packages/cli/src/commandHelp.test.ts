import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOOK_PAUSE_FILE } from '@salidium/daemon';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { requestedHelp, unknownInstallerOption } from './commandHelp.ts';
import { PAUSE_POLICY } from './pauseOnRun.ts';

const MAIN = join(dirname(fileURLToPath(import.meta.url)), 'main.ts');
const homes: string[] = [];

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

/** The real command, with every folder it could write to inside one throwaway folder. */
function salidium(args: string[], prepare: (root: string) => void = () => {}) {
  const root = mkdtempSync(join(tmpdir(), 'salidium-help-'));
  homes.push(root);
  mkdirSync(join(root, 'codex'));
  prepare(root);
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    ['--conditions=development', MAIN, ...args],
    {
      encoding: 'utf8',
      timeout: 20_000,
      env: {
        PATH: '/usr/bin:/bin',
        HOME: root,
        SALIDIUM_HOME: join(root, 'salidium'),
        CLAUDE_CONFIG_DIR: join(root, 'claude'),
        CODEX_HOME: join(root, 'codex'),
        XDG_DATA_HOME: join(root, 'share'),
        SALIDIUM_PORT: '0',
      },
    },
  );
  return { root, status, stdout, stderr };
}

let everything = '';
beforeAll(() => {
  everything = salidium(['--help']).stdout;
});

describe('--help after a command', () => {
  it('prints the help of that command and does not run it', () => {
    const { root, status, stdout } = salidium(['install-hooks', 'codex', '--help']);
    expect(status).toBe(0);
    expect(stdout).toContain('salidium install-hooks [claude-code|codex|all]');
    expect(stdout).not.toContain('salidium pause');
    expect(readdirSync(join(root, 'codex'))).toEqual([]);
    expect(existsSync(join(root, 'salidium'))).toBe(false);
  });

  it('says what to type without an install, whatever was asked for', () => {
    const note = 'type npx salidium in place of salidium';
    for (const args of [['--help'], ['status', '--help'], ['setup', '--help'], ['nonsense', '-h']])
      expect(requestedHelp(args, everything)?.split(note)).toHaveLength(2);
    expect(everything).toContain(note);
  });

  it('leaves a pause in place', () => {
    const marker = join('salidium', HOOK_PAUSE_FILE);
    const { root, status } = salidium(['pin', '-h'], (folder) => {
      mkdirSync(dirname(join(folder, marker)), { recursive: true });
      const now = Date.now();
      writeFileSync(
        join(folder, marker),
        JSON.stringify({
          version: 1,
          reason: 'manual',
          pausedAt: new Date(now).toISOString(),
          expiresAt: new Date(now + 3_600_000).toISOString(),
        }),
      );
    });
    expect(status).toBe(0);
    expect(existsSync(join(root, marker))).toBe(true);
  });

  it('is there for every command a person can run', () => {
    expect(requestedHelp(['--json', '--help'], everything)).toBe(everything);
    for (const [command, policy] of Object.entries(PAUSE_POLICY)) {
      if (policy === 'worker' || command.startsWith('-')) continue;
      for (const flag of ['--help', '-h'])
        expect(requestedHelp([command, 'x', flag], everything)).toContain('salidium');
    }
    const service = requestedHelp(['service', 'install', '--help'], everything);
    expect(service?.match(/salidium service/g)).toHaveLength(5);
    expect(service).not.toContain('salidium config');
    expect(requestedHelp(['mcp', '--help'], everything)).toContain('Take the Salidium MCP server');
    expect(requestedHelp(['start'], everything)).toBeUndefined();
  });
});

describe('a misspelled option of an installer', () => {
  it('stops it before it writes anything', () => {
    const { root, status, stderr } = salidium(['install-hooks', 'codex', '--dryrun']);
    expect(status).toBe(2);
    expect(stderr).toContain('--dryrun');
    expect(stderr).toContain('salidium install-hooks --help');
    expect(readdirSync(join(root, 'codex'))).toEqual([]);
  });

  it.each(['--dry-run=true', '--dry-run=1'])('stops %s, which would not be a preview', (option) => {
    const { root, status, stderr } = salidium(['mcp', 'install', 'codex', option]);
    expect(status).toBe(2);
    expect(stderr).toContain(option);
    expect(readdirSync(join(root, 'codex'))).toEqual([]);
    // Other commands have a preview too, and one of them rewrites the store without it.
    for (const command of ['maintenance optimize', 'doctor --bundle', 'mcp uninstall'])
      expect(unknownInstallerOption([...command.split(' '), option])).toBe(option);
    const bare = salidium([option]);
    expect(bare.status).toBe(2);
    expect(bare.stderr).not.toContain('undefined --help');
    expect(bare.stderr).toContain('npx salidium --help');
  });

  it('rejects --dry-run on commands that do not implement preview mode', () => {
    for (const line of [
      'retention 30 --dry-run',
      'retention apply --dry-run',
      'retention compact --dry-run',
      'storage forget --all --yes --dry-run',
      'storage compact --dry-run',
      'maintenance queue --dry-run',
      'forget claude-code:abc --yes --dry-run',
      'companion revoke abc --dry-run',
      'companion disable --dry-run',
      'doctor --dry-run',
    ]) {
      expect(unknownInstallerOption(line.split(' ')), line).toBe('--dry-run');
    }
    for (const line of [
      'maintenance optimize --dry-run',
      'storage optimize --dry-run',
      'doctor --bundle --dry-run',
      'mcp install codex --dry-run',
      'mcp uninstall codex --dry-run',
      'hook install pre-commit --dry-run',
      'hook uninstall pre-commit --dry-run',
    ]) {
      expect(unknownInstallerOption(line.split(' ')), line).toBeUndefined();
    }
    const doctorBare = salidium(['doctor', '--dry-run']);
    expect(doctorBare.status).toBe(2);
    expect(doctorBare.stderr).toContain('--dry-run requires --bundle');
  });

  it('is told from the options each one has', () => {
    for (const line of [
      'mcp install all --dry-run --config-dir=/x --command=salidium --with-guardrails --json',
      'mcp install codex --config-dir /x --fail-on-risk high',
      'mcp uninstall --dry-run',
      'mcp --stdio',
      'setup --companion --stack --no-companion --name=x --url=http://x --no-daemon --yes -y',
      'install-hooks codex --no-resume',
      'service status --json',
      'status --watcher',
    ])
      expect(unknownInstallerOption(line.split(' ')), line).toBeUndefined();
    for (const [line, option] of [
      ['mcp install --dryrun', '--dryrun'],
      ['--json mcp uninstall --dry-run --all', '--all'],
      ['setup --compaion', '--compaion'],
      ['service install --at-login=no', '--at-login=no'],
      ['uninstall-hooks -n', '-n'],
    ] as const)
      expect(unknownInstallerOption(line.split(' ')), line).toBe(option);
  });

  // Each has a program to start, so each has its own time.
  for (const args of [
    ['config', 'set', 'providers.enabled', 'claude-code', 'codex'],
    ['install-hooks', 'claude-code', 'codex'],
    ['uninstall-hooks', 'claude-code', 'codex'],
    ['explanations', 'off', 'extra'],
    ['service', 'uninstall', 'extra'],
    ['retention', '30', 'extra'],
    ['install-hooks', 'codex', '--json'],
    ['install-hooks', 'codex', '--quiet'],
    ['uninstall-hooks', 'codex', '--json'],
    ['uninstall-hooks', 'codex', '--quiet'],
    ['explanations', '--json'],
    ['retention', '--json'],
    ['uninstall', '--json'],
    ['status', '--interval', '0.1'],
    ['doctor', '--bundle', '--output='],
  ])
    it(`rejects an extra argument or a flag it does not have: ${args.join(' ')}`, () => {
      expect(salidium(args).status).toBe(2);
    });

  it('names the command that took over from an old name', () => {
    for (const cmd of ['check', 'verify-turn']) {
      const help = requestedHelp([cmd, '--help'], everything) ?? '';
      expect(help).toContain('check-session');
      expect(help).not.toContain('salidium pause');
    }
  });
});
