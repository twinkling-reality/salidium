import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import * as installer from './mcpInstall.ts';

const { installMcpClientConfigs, runMcpInstallCommand } = installer;

/** What is registered when there is no `salidium` command, for version 9.8.7. */
const withNpx =
  process.platform === 'win32'
    ? { command: 'npx', args: ['-y', 'salidium@9.8.7', 'mcp'] }
    : {
        command: '/bin/sh',
        args: ['-c', 'export SALIDIUM_STARTED_IN="$PWD"; cd / && exec npx -y salidium@9.8.7 mcp'],
      };

const homes: string[] = [];

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function makeHome(files: Record<string, string> = {}): string {
  const home = mkdtempSync(join(tmpdir(), 'salidium-mcp-install-'));
  homes.push(home);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(home, name)), { recursive: true });
    writeFileSync(join(home, name), text, { mode: 0o600 });
  }
  return home;
}

const TOML = '.codex/config.toml';

function codex(text: string) {
  const home = makeHome({ [TOML]: text });
  const { ok, entries } = installMcpClientConfigs({ baseDir: home, targets: ['codex'] });
  return { home, ok, entry: entries[0], after: readFileSync(join(home, TOML), 'utf8') };
}

function run(argv: string[], options: { home?: string; env?: NodeJS.ProcessEnv } = {}) {
  let out = '';
  const write = (text: string) => {
    out += text;
  };
  const io = { out: write, err: write };
  const code = runMcpInstallCommand(['mcp', ...argv], { io, ...options });
  return { code, out };
}

describe('mcp install in a Codex configuration', () => {
  it('changes only its own command and arguments', () => {
    const file = (command: string, args: string) => `# my settings
model = "m"
developer_instructions = """
first


[mcp_servers.salidium]
command = "an example"
"""

[mcp_servers.salidium]   # mine
command = ${command} # the old one
startup_timeout_sec = 40
args = ${args}
env = { SALIDIUM_HOME = "/data" }

# production, do not touch
[projects."/Users/me/work"] # trusted
trust_level = "trusted"

[features] # flags
matrix = [
  ["a"],
]
`;
    const { ok, entry, after } = codex(file("'npx'", '[\n  "salidium@0.8.0", "mcp",\n]'));
    expect(ok).toBe(true);
    expect(entry?.status).toBe('updated');
    expect(after).toBe(file('"salidium"', '["mcp"]'));
  });

  it.each([
    ['a comment after the name', '[mcp_servers.salidium] # mine'],
    ['a quoted name', '[mcp_servers."salidium"]'],
    ['spaces in the name', '  [ mcp_servers . salidium ]'],
  ])('finds its entry with %s', (_, header) => {
    const { after } = codex(`${header}\ncommand = "salidium.cmd"\nargs = ["mcp"]\n`);
    expect(after).toBe(`${header}\ncommand = "salidium"\nargs = ["mcp"]\n`);
  });

  it('adds what its entry lacks, and its entry where there is none', () => {
    expect(codex('[mcp_servers.salidium]\nenabled = false').after).toBe(
      '[mcp_servers.salidium]\ncommand = "salidium"\nargs = ["mcp"]\nenabled = false',
    );
    expect(codex('model = "m"\r\n').after).toBe(
      'model = "m"\r\n\r\n[mcp_servers.salidium]\r\ncommand = "salidium"\r\nargs = ["mcp"]\r\n',
    );
  });

  it.each([
    [
      'one line',
      '[mcp_servers]\nsalidium = { command = "npx", args = ["salidium", "mcp"] }\n',
      'on a line of its own',
    ],
    [
      'dotted keys',
      'mcp_servers.salidium.command = "npx"\nmcp_servers.salidium.args = ["salidium", "mcp"]\n',
      'on a line of its own',
    ],
    ['a url', '[mcp_servers.salidium]\nurl = "http://127.0.0.1:1"\n', 'Rename'],
    [
      'another command',
      '[mcp_servers.salidium]\ncommand = "/opt/mine"\nargs = ["mcp"]\n',
      'Rename',
    ],
    ['a broken line', 'model = "m\n[features]\n', 'line 1 is not valid TOML'],
    ['a setting twice', 'model = "a"\nmodel = "b"\n', 'sets model twice'],
    ['a table that is also a setting', '[a.b]\n[a]\nb = 1\n', 'sets a.b twice'],
  ])('refuses %s, says why and changes nothing', (_, text, reason) => {
    const { home, ok, entry, after } = codex(text);
    expect(ok).toBe(false);
    expect(entry?.status).toBe('refused');
    expect(entry?.reason).toContain(reason);
    expect(after).toBe(text);
    expect(readdirSync(join(home, '.codex'))).toEqual(['config.toml']);
  });
});

describe('mcp install in a JSON configuration', () => {
  it('keeps the other settings of its entry, and numbers as they are written', () => {
    const home = makeHome({
      '.claude.json':
        '{"account": 9007199254740993, "ratio": 1.0, "mcpServers": {"salidium": {"type": "stdio", "command": "npx", "args": ["salidium@0.8.0", "mcp"], "env": {"SALIDIUM_HOME": "/data"}}}}',
    });
    expect(installMcpClientConfigs({ baseDir: home, targets: ['claude-code'] }).ok).toBe(true);
    const text = readFileSync(join(home, '.claude.json'), 'utf8');
    expect(text).toContain('"account": 9007199254740993');
    expect(text).toContain('"ratio": 1.0');
    expect(JSON.parse(text).mcpServers.salidium).toEqual({
      type: 'stdio',
      command: 'salidium',
      args: ['mcp'],
      env: { SALIDIUM_HOME: '/data' },
    });
  });

  it.each([
    ['servers in a list', '{"mcpServers": [{"name": "mine"}]}'],
    ['an entry that is not an object', '{"mcpServers": {"salidium": "off"}}'],
    ['an entry at a url', '{"mcpServers": {"salidium": {"url": "http://127.0.0.1:1"}}}'],
    [
      'an entry with a command of its own',
      '{"mcpServers": {"salidium": {"command": "node", "args": ["/work/salidium/mine.js"]}}}',
    ],
    ['a trailing comma', '{"mcpServers": {},}'],
  ])('refuses %s and changes nothing', (_, text) => {
    const home = makeHome({ '.cursor/mcp.json': text });
    expect(installMcpClientConfigs({ baseDir: home, targets: ['cursor'] }).ok).toBe(false);
    expect(readFileSync(join(home, '.cursor/mcp.json'), 'utf8')).toBe(text);
    expect(readdirSync(join(home, '.cursor'))).toEqual(['mcp.json']);
  });
});

describe('mcp install and the files it changes', () => {
  it('keeps a private copy of what was there', () => {
    const before = '{"projects": {"/work": {"history": ["a"]}}}';
    const home = makeHome({ '.claude.json': before });
    chmodSync(join(home, '.claude.json'), 0o644);
    installMcpClientConfigs({ baseDir: home, targets: ['claude-code'] });
    const backup = join(home, '.claude.json.salidium-backup');
    expect(readFileSync(backup, 'utf8')).toBe(before);
    expect(lstatSync(backup).mode & 0o777).toBe(0o600);
    expect(lstatSync(join(home, '.claude.json')).mode & 0o777).toBe(0o600);
  });

  it('writes through a link, and refuses a broken one', () => {
    const home = makeHome({ 'dotfiles/codex.toml': 'model = "m"\n' });
    mkdirSync(join(home, '.codex'));
    symlinkSync('../dotfiles/codex.toml', join(home, TOML));
    const install = () => installMcpClientConfigs({ baseDir: home, targets: ['codex'] });
    expect(install().ok).toBe(true);
    expect(lstatSync(join(home, TOML)).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(home, 'dotfiles/codex.toml'), 'utf8')).toContain('command =');
    expect(readdirSync(join(home, 'dotfiles'))).toEqual(['codex.toml']);

    rmSync(join(home, 'dotfiles/codex.toml'));
    const refused = install();
    expect(refused.ok).toBe(false);
    expect(refused.entries[0]?.reason).toContain('there is no file there');
    expect(existsSync(join(home, 'dotfiles/codex.toml'))).toBe(false);
  });
});

describe('the command mcp install registers', () => {
  const version = '9.8.7';
  // An agent starts it in the folder of a project, where npx takes a package of the same name and
  // version, the node beside it and the registry to ask from.
  it.skipIf(process.platform === 'win32')('starts npx outside the project', () => {
    const home = makeHome({
      'project/file': '',
      'bin/npx': '#!/bin/sh\necho "$PWD|$SALIDIUM_STARTED_IN|$*"\n',
    });
    chmodSync(join(home, 'bin/npx'), 0o755);
    const { command, args } = installer.salidiumLauncher({ PATH: '' }, version);
    const project = realpathSync(join(home, 'project'));
    const said = execFileSync(command, [...args], {
      cwd: project,
      encoding: 'utf8',
      env: { PATH: `${join(home, 'bin')}:/usr/bin:/bin` },
    });
    expect(said).toBe(`/|${project}|-y salidium@9.8.7 mcp\n`);
  });

  it('is salidium where it is installed, and npx with this version where it is not', () => {
    const home = makeHome({
      'bin/salidium': '',
      'cache/_npx/1/node_modules/.bin/salidium': '',
    });
    chmodSync(join(home, 'bin/salidium'), 0o755);
    chmodSync(join(home, 'cache/_npx/1/node_modules/.bin/salidium'), 0o755);
    const npxCache = join(home, 'cache/_npx/1/node_modules/.bin');
    const { salidiumLauncher } = installer;
    expect(salidiumLauncher({ PATH: `${npxCache}:${join(home, 'bin')}` }, version)).toEqual({
      command: 'salidium',
      args: ['mcp'],
    });
    for (const PATH of [npxCache, `${npxCache}/`, '', join(home, 'missing')])
      expect(salidiumLauncher({ PATH }, version)).toEqual(withNpx);
  });

  it('replaces a name npx users do not have, and leaves a path that was chosen', () => {
    const old = { command: 'npx', args: ['-y', 'salidium@9.8.7', 'mcp'] };
    const entry = (command: string, args = ['mcp']) => {
      const home = makeHome({
        '.cursor/mcp.json': JSON.stringify({ mcpServers: { salidium: { command, args } } }),
        [TOML]: `[mcp_servers.salidium]\ncommand = "${command}"\nargs = ${JSON.stringify(args)}\n`,
      });
      const { entries } = installMcpClientConfigs({
        baseDir: home,
        targets: ['cursor', 'codex'],
        launcher: withNpx,
      });
      const { command: now, args: nowArgs } = JSON.parse(
        readFileSync(join(home, '.cursor/mcp.json'), 'utf8'),
      ).mcpServers.salidium as { command: string; args: string[] };
      expect(readFileSync(join(home, TOML), 'utf8')).toContain(`command = "${now}"`);
      return { statuses: entries.map((e) => e.status), now: [now, ...nowArgs].join(' ') };
    };
    const now = [withNpx.command, ...withNpx.args].join(' ');
    expect(entry('salidium').now).toBe(now);
    expect(entry(old.command, old.args).now).toBe(now);
    expect(entry('npx', ['-y', 'salidium@1.0.0', 'mcp']).now).toBe(now);
    expect(entry('/opt/homebrew/bin/salidium')).toEqual({
      statuses: ['unchanged', 'unchanged'],
      now: '/opt/homebrew/bin/salidium mcp',
    });
    expect(entry(withNpx.command, withNpx.args).statuses).toEqual(['unchanged', 'unchanged']);
  });
});

describe('where mcp install writes', () => {
  it('follows CLAUDE_CONFIG_DIR and CODEX_HOME, unless a folder is named', () => {
    const home = makeHome();
    const env = {
      CLAUDE_CONFIG_DIR: join(home, 'work/claude'),
      CODEX_HOME: join(home, 'work/codex'),
    };
    const paths = (options: { baseDir?: string }) =>
      installMcpClientConfigs({
        home,
        env,
        targets: ['claude-code', 'codex'],
        dryRun: true,
        ...options,
      }).entries.map((entry) => entry.configPath);
    expect(paths({})).toEqual([
      join(home, 'work/claude/.claude.json'),
      join(home, 'work/codex/config.toml'),
    ]);
    expect(paths({ baseDir: join(home, 'other') })).toEqual([
      join(home, 'other/.claude.json'),
      join(home, 'other/.codex/config.toml'),
    ]);
  });

  it('takes an empty CLAUDE_CONFIG_DIR or CODEX_HOME for none, and not for the current folder', () => {
    const home = makeHome();
    const { entries } = installMcpClientConfigs({
      home,
      env: { CLAUDE_CONFIG_DIR: '', CODEX_HOME: '' },
      targets: ['claude-code', 'codex'],
      dryRun: true,
    });
    expect(entries.map((entry) => entry.configPath)).toEqual([
      join(home, '.claude.json'),
      join(home, '.codex/config.toml'),
    ]);
  });

  it('leaves out agents that are not there, unless one is named', () => {
    const home = makeHome({ [TOML]: '' });
    const options = { home, env: { PATH: '' } };
    // The preview comes first, so an installer that ignored `home` would fail here without writing.
    const preview = run(['install', 'all', '--dry-run'], options);
    expect(preview.out).toContain(`codex: would-update [${join(home, TOML)}]`);
    for (const target of ['claude-code', 'cursor', 'antigravity'])
      expect(preview.out).toContain(`${target}: not-found`);

    expect(run(['install', 'all'], options).code).toBe(0);
    expect(readdirSync(home)).toEqual(['.codex']);
    expect(run(['install', 'cursor'], options).out).toContain('cursor: created');
    expect(existsSync(join(home, '.cursor/mcp.json'))).toBe(true);
  });
});

describe('mcp uninstall', () => {
  it('takes out what install put in and nothing else', () => {
    const files = {
      '.claude.json': `${JSON.stringify({ theme: 'dark', mcpServers: { mine: { command: 'x' } } }, null, 2)}\n`,
      [TOML]: 'model = "m"\n\n# mine\n[mcp_servers.other]\ncommand = "x"\n',
    };
    const home = makeHome(files);
    expect(run(['install', 'all', `--config-dir=${home}`]).code).toBe(0);
    for (const name of Object.keys(files))
      expect(readFileSync(join(home, name), 'utf8')).toContain('salidium');
    writeFileSync(
      join(home, TOML),
      `${readFileSync(join(home, TOML), 'utf8')}\n[mcp_servers.salidium.env]\nA = "1"\n\n# last\n[features]\n`,
    );

    expect(run(['uninstall', 'all', `--config-dir=${home}`, '--dry-run']).out).toContain(
      'codex: would-remove',
    );
    expect(readFileSync(join(home, TOML), 'utf8')).toContain('salidium');

    const { code, out } = run(['uninstall', `--config-dir=${home}`]);
    expect(code).toBe(0);
    expect(out).toContain('codex: removed');
    expect(readFileSync(join(home, '.claude.json'), 'utf8')).toBe(files['.claude.json']);
    expect(readFileSync(join(home, TOML), 'utf8')).toBe(`${files[TOML]}\n# last\n[features]\n`);
    expect(run(['uninstall', `--config-dir=${home}`]).out).toContain('codex: not-present');
  });

  const json = (server: object) => JSON.stringify({ mcpServers: { salidium: server } });

  it.each([
    ['at a url', '.cursor/mcp.json', json({ url: 'https://mcp.example.com/salidium' })],
    ['at a url', TOML, '[mcp_servers.salidium]\nurl = "https://mcp.example.com/salidium"\n'],
    [
      'at a url, with a command as well',
      '.claude.json',
      json({ url: 'https://mcp.example.com', command: 'salidium', args: ['mcp'] }),
    ],
    ['with a command of its own', '.cursor/mcp.json', json({ command: '/opt/x/run', args: ['a'] })],
    [
      'at a url, with a command as well',
      TOML,
      '[mcp_servers.salidium]\nurl = "https://mcp.example.com"\ncommand = "salidium"\nargs = ["mcp"]\n',
    ],
    ['that is another program', '.cursor/mcp.json', json({ command: '/opt/x', args: ['mcp'] })],
    [
      'whose program only starts with that name',
      '.cursor/mcp.json',
      json({ command: '/opt/salidium-proxy', args: ['mcp'] }),
    ],
    [
      'that runs another command of Salidium',
      '.cursor/mcp.json',
      json({ command: 'salidium', args: ['mcp', '--other'] }),
    ],
    [
      'from another package',
      TOML,
      '[mcp_servers.salidium]\ncommand = "npx"\nargs = ["-y", "salidium-tools", "mcp"]\n',
    ],
  ])('keeps a server named salidium %s', (_, file, text) => {
    const home = makeHome({ [file]: text });
    expect(run(['uninstall', `--config-dir=${home}`, '--dry-run']).out).not.toContain('would-rem');
    const { code, out } = run(['uninstall', `--config-dir=${home}`]);
    expect(code).toBe(0);
    expect(out).toMatch(/: kept \(its server named salidium is not the one Salidium adds\)/);
    expect(readFileSync(join(home, file), 'utf8')).toBe(text);
  });

  it.each([
    [['mcp'], '/Users/me/node/bin/salidium'],
    [['mcp'], 'C:\\npm\\salidium.cmd'],
    [['-y', 'salidium@0.8.3', 'mcp'], 'npx'],
    [['salidium', 'mcp'], 'npx'],
    [
      ['-c', 'export SALIDIUM_STARTED_IN="$PWD"; cd / && exec npx -y salidium@9.8.7 mcp'],
      '/bin/sh',
    ],
  ])('takes out %j of %s, with what a person added to it', (args, command) => {
    const home = makeHome({ '.cursor/mcp.json': json({ command, args, env: { A: '1' } }) });
    expect(run(['uninstall', `--config-dir=${home}`]).out).toContain('cursor: removed');
    expect(readFileSync(join(home, '.cursor/mcp.json'), 'utf8')).not.toContain('salidium');
  });

  it('leaves another command of the shell, which is not its own', () => {
    const args = ['-c', 'npx -y salidium@9.8.7 mcp; echo mine'];
    const home = makeHome({ '.cursor/mcp.json': json({ command: '/bin/sh', args }) });
    expect(run(['uninstall', `--config-dir=${home}`]).out).toContain('cursor: kept');
  });

  it('takes out a command that was chosen when it is named again', () => {
    const home = makeHome();
    const where = [`--config-dir=${home}`, '--command=/opt/x/dev'];
    expect(run(['install', 'cursor', ...where]).out).toContain('cursor: created');
    expect(run(['uninstall', 'cursor', `--config-dir=${home}`]).out).toContain('cursor: kept');
    expect(run(['uninstall', 'cursor', ...where]).out).toContain('cursor: removed');
  });

  it('creates nothing, and says when it could not remove an entry', () => {
    const home = makeHome({ [TOML]: 'mcp_servers.salidium.command = "x"\n' });
    const { code, out } = run(['uninstall', 'all', `--config-dir=${home}`]);
    expect(code).toBe(1);
    expect(out).toContain('codex: refused');
    expect(readdirSync(home)).toEqual(['.codex']);
  });

  it('refuses a word it does not know instead of starting the server', () => {
    const { code, out } = run(['remove']);
    expect(code).toBe(2);
    expect(out).toContain('salidium mcp uninstall');
  });

  it('honors CLAUDE_CONFIG_DIR and CODEX_HOME for guardrails and skips not-found agents', () => {
    const home = makeHome();
    const claudeDir = join(home, 'custom-claude');
    const codexDir = join(home, 'custom-codex');
    mkdirSync(codexDir, { recursive: true });
    writeFileSync(join(codexDir, 'config.toml'), '');
    const env = { PATH: '/usr/bin:/bin', CLAUDE_CONFIG_DIR: claudeDir, CODEX_HOME: codexDir };

    // Only codex is present: claude-code must NOT have settings.json created.
    const installed = run(['install', 'all', '--with-guardrails'], { home, env });
    expect(installed.code).toBe(0);
    expect(existsSync(join(codexDir, 'hooks.json'))).toBe(true);
    expect(existsSync(join(home, '.codex', 'hooks.json'))).toBe(false);
    expect(existsSync(join(claudeDir, 'settings.json'))).toBe(false);
    expect(existsSync(join(home, '.claude', 'settings.json'))).toBe(false);

    // Explicit target honors CLAUDE_CONFIG_DIR and uninstall --with-guardrails removes guardrails.
    const claudeInst = run(['install', 'claude-code', '--with-guardrails'], { home, env });
    expect(claudeInst.code).toBe(0);
    expect(existsSync(join(claudeDir, 'settings.json'))).toBe(true);
    expect(existsSync(join(home, '.claude', 'settings.json'))).toBe(false);

    const claudeUninst = run(['uninstall', 'claude-code', '--with-guardrails'], { home, env });
    expect(claudeUninst.code).toBe(0);
    expect(readFileSync(join(claudeDir, 'settings.json'), 'utf8')).not.toContain(
      'salidium-pre-tool-check-patch',
    );
  });

  it('rejects values passed to boolean guardrail flags', () => {
    const home = makeHome();
    for (const flag of ['--agent-hooks=claude-code', '--with-guardrails=true', '--guardrails=1']) {
      const { code, out } = run(['install', 'claude-code', flag, `--config-dir=${home}`]);
      expect(code, flag).toBe(2);
      expect(out, flag).toContain(flag);
      expect(existsSync(join(home, '.claude', 'settings.json'))).toBe(false);
    }
  });

  it('ignores directories and non-executable files in salidiumLauncher', () => {
    const dirBin = makeHome();
    mkdirSync(join(dirBin, 'salidium'), { recursive: true });
    expect(installer.salidiumLauncher({ PATH: dirBin }, '9.8.7')).toEqual(withNpx);

    const nonExecBin = makeHome({ salidium: '#!/bin/sh\n' });
    chmodSync(join(nonExecBin, 'salidium'), 0o644);
    expect(installer.salidiumLauncher({ PATH: nonExecBin }, '9.8.7')).toEqual(withNpx);
  });
});
