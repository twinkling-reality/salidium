import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { providerIntegrations } from '../integrations.ts';
import { installAgentGuardrailHooks } from './hookInstall.ts';
import { installMcpClientConfigs } from './mcpInstall.ts';
import { daemonLeft } from './shared.ts';
import { type BackgroundParts, runUninstallCommand } from './uninstall.ts';

const roots: string[] = [];
const daemons: ChildProcess[] = [];

afterEach(() => {
  // Also after a timeout, which leaves the test where it waits.
  for (const daemon of daemons.splice(0)) daemon.kill('SIGKILL');
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

const SETTINGS = '.claude/settings.json';
const HOOKS = '.codex/hooks.json';
const mine = '{\n  "theme": "dark"\n}\n';

/** Someone with both agents who never connected Salidium. */
function agents() {
  const userHome = mkdtempSync(join(tmpdir(), 'salidium-uninstall-'));
  roots.push(userHome);
  mkdirSync(join(userHome, '.claude'));
  mkdirSync(join(userHome, '.codex'));
  writeFileSync(join(userHome, SETTINGS), mine);
  writeFileSync(join(userHome, '.codex/config.toml'), 'model = "m"\n');
  return {
    userHome,
    salidiumHome: join(userHome, '.salidium'),
    env: { PATH: '' },
    read: (name: string) => readFileSync(join(userHome, name), 'utf8'),
  };
}

/** Someone who connected everything, with a setting of their own in each file. */
function connected() {
  const context = agents();
  const { userHome } = context;
  for (const agent of providerIntegrations) agent.install(context);
  installMcpClientConfigs({ home: userHome, env: context.env, targets: ['claude-code', 'codex'] });
  return context;
}

async function uninstall(
  context: ReturnType<typeof connected>,
  {
    yes = false,
    answer,
    extra,
    ...parts
  }: Partial<BackgroundParts> & {
    yes?: boolean;
    answer?: boolean;
    extra?: string;
  } = {},
) {
  let out = '';
  const calls: string[] = [];
  const write = (text: string) => {
    out += text;
  };
  const code = await runUninstallCommand(
    extra,
    {
      ...context,
      yes,
      background: {
        serviceInstalled: () => false,
        daemon: async () => 'absent',
        remove: async () => {
          // What agents call goes first, so that nothing calls a Salidium that is gone.
          calls.push(context.read(SETTINGS).includes('relay.sh') ? 'too early' : 'background');
        },
        ...parts,
      },
    },
    {
      out: write,
      err: write,
      ...(answer === undefined ? {} : { ask: async () => answer }),
    },
  );
  return { code, out, calls };
}

describe('salidium uninstall', () => {
  it('removes hooks, then servers, then what runs, and keeps everything else', async () => {
    const context = connected();
    const { code, out, calls } = await uninstall(context, {
      yes: true,
      serviceInstalled: () => true,
      daemon: async () => 'reachable',
    });
    expect(code).toBe(0);
    for (const line of [
      `Hooks of Claude Code: ${join(context.userHome, SETTINGS)}`,
      `Hooks of Codex: ${join(context.userHome, HOOKS)}`,
      `MCP server in claude-code: ${join(context.userHome, '.claude.json')}`,
      `MCP server in codex: ${join(context.userHome, '.codex/config.toml')}`,
      'Login service and menu bar',
      'Salidium running in the background',
      `Reports and settings: ${context.salidiumHome}`,
    ])
      expect(out).toContain(line);
    expect(calls).toEqual(['background']);
    expect(JSON.parse(context.read(SETTINGS))).toMatchObject({ theme: 'dark' });
    expect(context.read(HOOKS)).not.toContain('relay.sh');
    expect(context.read('.claude.json')).not.toContain('salidium');
    expect(context.read('.codex/config.toml')).toBe('model = "m"\n');
    expect(existsSync(context.salidiumHome)).toBe(true);

    const again = await uninstall(context, { yes: true });
    expect(again.code).toBe(0);
    expect(again.out).toContain('not connected to any agent');
  });

  it('changes nothing without a yes', async () => {
    const context = connected();
    const files = [SETTINGS, HOOKS, '.claude.json', '.codex/config.toml'];
    const before = files.map(context.read);
    const no = await uninstall(context, { answer: false });
    expect(no.code).toBe(0);
    const silent = await uninstall(context);
    expect(silent.code).toBe(1);
    expect(silent.out).toContain('salidium uninstall --yes');
    const one = await uninstall(context, { yes: true, extra: 'codex' });
    expect(one.code).toBe(2);
    expect([...no.calls, ...silent.calls, ...one.calls]).toEqual([]);
    expect(files.map(context.read)).toEqual(before);
  });

  it('removes the rest when one part fails, names it, and exits 1', async () => {
    const context = connected();
    const broken = 'model = "m\n[mcp_servers.salidium]\n';
    writeFileSync(join(context.userHome, '.codex/config.toml'), broken);
    const { code, out } = await uninstall(context, {
      yes: true,
      remove: async () => {
        throw new Error('process 7 is still running');
      },
    });
    expect(code).toBe(1);
    expect(out).toContain('MCP server in codex: line 1 is not valid TOML');
    expect(out).toContain('process 7 is still running');
    expect(out).not.toContain('Removed.');
    expect(context.read('.codex/config.toml')).toBe(broken);
    expect(context.read(SETTINGS)).not.toContain('relay.sh');
    expect(context.read('.claude.json')).not.toContain('salidium');
  });

  it("keeps a server named salidium that is somebody else's, and names it", async () => {
    const context = connected();
    const other = '{"mcpServers":{"salidium":{"url":"https://mcp.example.com"}}}';
    writeFileSync(join(context.userHome, '.claude.json'), other);
    const { code, out } = await uninstall(context, { yes: true });
    expect(code).toBe(0);
    expect(out).not.toContain('MCP server in claude-code');
    expect(out).toContain(
      `The server named salidium in claude-code, which Salidium did not add: ${join(context.userHome, '.claude.json')}`,
    );
    expect(context.read('.claude.json')).toBe(other);
  });

  it('says that prompts still wait to be read, and which folders it did not look in', async () => {
    const context = connected();
    expect((await uninstall(agents(), { yes: true })).out).not.toContain('did not read');
    const spool = join(context.salidiumHome, 'spool', 'pending');
    mkdirSync(spool, { recursive: true });
    for (const name of ['1', '2']) writeFileSync(join(spool, `${name}.ready.json`), '{}');
    const { out } = await uninstall(context, { yes: true });
    expect(out).toContain(
      `Prompts and other records that Salidium did not read yet: 2 files in ${join(context.salidiumHome, 'spool')}`,
    );
    expect(out).toContain('salidium mcp uninstall --config-dir=PATH');
    expect(out).toContain('CLAUDE_CONFIG_DIR');
    expect(out).toContain('CODEX_HOME');
  });

  it('finds nothing in settings it cannot parse when they do not name Salidium', async () => {
    const context = agents();
    writeFileSync(join(context.userHome, SETTINGS), '{ "theme": "dark", // mine\n}');
    writeFileSync(join(context.userHome, '.codex/config.toml'), 'model = "m\n');
    const { code, out } = await uninstall(context, { yes: true });
    expect(out).toContain('not connected to any agent');
    expect(code).toBe(0);
  });

  it('still says that hooks are there when settings it cannot parse name them', async () => {
    const context = connected();
    const broken = `${context.read(SETTINGS)}// mine\n`;
    writeFileSync(join(context.userHome, SETTINGS), broken);
    const { code, out } = await uninstall(context, { yes: true });
    expect(code).toBe(1);
    expect(out).toMatch(/Not removed:\n {2}Hooks of Claude Code: .*not valid JSON/);
    expect(context.read(SETTINGS)).toBe(broken);
  });

  it('still says that hooks are there when the settings are not UTF-8', async () => {
    const context = connected();
    const latin1 = Buffer.from(context.read(SETTINGS).replace('{', '{"a":"\u00e9",'), 'latin1');
    writeFileSync(join(context.userHome, SETTINGS), latin1);
    const { code, out } = await uninstall(context, { yes: true });
    expect(code).toBe(1);
    expect(out).toMatch(/Not removed:\n {2}Hooks of Claude Code: .*not saved as UTF-8/);
    expect(readFileSync(join(context.userHome, SETTINGS))).toEqual(latin1);
  });

  it('says which settings it could not look into, without failing', async () => {
    const context = agents();
    rmSync(join(context.userHome, SETTINGS));
    symlinkSync(join(context.userHome, 'gone.json'), join(context.userHome, SETTINGS));
    const { code, out } = await uninstall(context, { yes: true });
    expect(code).toBe(0);
    expect(out).not.toContain('This will be removed');
    expect(out).toMatch(/Hooks of Claude Code, if there are any: .*there is no file there/);

    mkdirSync(join(context.userHome, '.cursor'));
    symlinkSync(join(context.userHome, 'gone.json'), join(context.userHome, '.cursor', 'mcp.json'));
    expect((await uninstall(context, { yes: true })).out).toMatch(
      /MCP server in cursor, if there is one: .*there is no file there/,
    );
  });

  it('does not call a process Salidium that does not answer as it', async () => {
    const context = connected();
    const { out } = await uninstall(context, { answer: false, daemon: async () => 'unresponsive' });
    expect(out).not.toContain('Salidium running in the background');
    expect(out).toContain('Salidium in the background, if it still runs: it does not answer');

    const left = { pid: 7, exited: false, signaled: false };
    // The number in daemon.json can belong to another program by now, which was never asked.
    expect(daemonLeft(left, '', '/s')).toMatch(
      /^Process 7 did not answer as Salidium, .*left alone/,
    );
    expect(daemonLeft(left, '', '/s')).toContain(join('/s', 'daemon.json'));
    expect(daemonLeft({ ...left, signaled: true }, '')).toBe(
      'Salidium (process 7) was asked to stop a minute ago and is still ending. Give it a few minutes; if that process is still there then, end it.',
    );
    expect(daemonLeft({ ...left, busy: true })).toContain('Salidium (process 7) is running but');
    expect(daemonLeft({ ...left, signaled: true, exited: true })).toBeUndefined();
    expect(daemonLeft(undefined)).toBeUndefined();
  });

  it('still finds the hooks when the Salidium folder was deleted first', async () => {
    const context = connected();
    rmSync(context.salidiumHome, { recursive: true });
    const { code, out } = await uninstall(context, { yes: true });
    expect(code).toBe(0);
    expect(out).not.toContain('Reports and settings:');
    expect(context.read(SETTINGS)).not.toContain('relay.sh');
    expect(existsSync(context.salidiumHome)).toBe(false);
  });

  it('detects and removes Salidium agent guardrail hooks', async () => {
    const context = agents();
    const installed = installAgentGuardrailHooks({
      baseDir: context.userHome,
      targets: ['claude-code', 'codex'],
    });
    expect(installed.ok).toBe(true);
    const { code, out } = await uninstall(context, { yes: true });
    expect(code).toBe(0);
    expect(out).not.toContain('Salidium is not connected to any agent');
    expect(out).toContain('guardrail hooks');
    expect(context.read(SETTINGS)).not.toContain('salidium-pre-tool-check-patch');
    expect(context.read(HOOKS)).not.toContain('salidium-post-tool-verify-attribution');
  });

  it('says what to do by hand when the guardrail is behind a link', async () => {
    const context = agents();
    installAgentGuardrailHooks({ baseDir: context.userHome, targets: ['claude-code'] });
    renameSync(join(context.userHome, '.claude'), join(context.userHome, 'dotfiles'));
    symlinkSync('dotfiles', join(context.userHome, '.claude'));
    const { code, out } = await uninstall(context, { yes: true });
    expect(code).toBe(1);
    expect(context.read(SETTINGS)).toContain('salidiumManaged');
    expect(out).toContain(
      'Agent guardrail hooks of claude-code: the file or a folder on the way to it is a link, and Salidium does not write through one. Delete the hook marked salidiumManaged by hand',
    );
  });
});

describe('a Salidium folder that is deleted while Salidium runs', () => {
  it('ends the daemon, which no command could find any more', async () => {
    const root = mkdtempSync(join(tmpdir(), 'salidium-orphan-'));
    roots.push(root);
    const home = join(root, 'salidium');
    const main = join(dirname(fileURLToPath(import.meta.url)), '..', 'main.ts');
    const daemon = spawn(process.execPath, ['--conditions=development', main, 'daemon'], {
      stdio: ['ignore', 'pipe', 'ignore'],
      env: {
        PATH: '/usr/bin:/bin',
        HOME: root,
        SALIDIUM_HOME: home,
        CLAUDE_CONFIG_DIR: join(root, 'claude'),
        CODEX_HOME: join(root, 'codex'),
        XDG_DATA_HOME: join(root, 'share'),
        SALIDIUM_PORT: '0',
        SALIDIUM_HISTORY_DAYS: '0',
        SALIDIUM_EXPLAINER: 'off',
      },
    });
    daemons.push(daemon);
    const exit = once(daemon, 'exit');
    // It says so once it is up. Before that it still writes into the folder.
    await once(daemon.stdout, 'data');
    expect(existsSync(join(home, 'daemon.json'))).toBe(true);
    rmSync(home, { recursive: true, maxRetries: 5, retryDelay: 20 });
    expect(await exit).toEqual([0, null]);
    expect(existsSync(home)).toBe(false);
  }, 30_000);
});
