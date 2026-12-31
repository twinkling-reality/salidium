/**
 * Attacks on `salidium mcp install`, `--with-guardrails`, `salidium hook install|uninstall`.
 *
 * Every test asserts the secure or loss-free behaviour, so a red test is an attack that worked.
 * Everything runs under a throwaway home. `HOME` itself is redirected before each test, so a
 * missing `baseDir` cannot reach the real provider settings either.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installClaudeCodeHooks } from '../hookInstaller.ts';
import { gitHookStates, installAgentGuardrailHooks, installGitHooks } from './hookInstall.ts';
import { GATE_FIRED } from './hookRun.ts';
import { installMcpClientConfigs, type McpClientTarget } from './mcpInstall.ts';

const CLI_MAIN = resolve(dirname(fileURLToPath(import.meta.url)), '../main.ts');
const SAVED_ENV = ['HOME', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'] as const;

let base = '';
let home = '';
const saved = new Map<string, string | undefined>();

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'salidium-atk-inst-')));
  home = join(base, 'home');
  mkdirSync(home);
  for (const key of SAVED_ENV) saved.set(key, process.env[key]);
  process.env.HOME = home;
  if (homedir() !== home) throw new Error('HOME redirect failed; refusing to touch the real home');
  process.env.GIT_CONFIG_GLOBAL = join(base, 'gitconfig');
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  writeFileSync(join(base, 'gitconfig'), '[user]\n\tname = T\n\temail = t@example.com\n');
});

afterEach(() => {
  for (const key of SAVED_ENV) {
    const value = saved.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(base, { recursive: true, force: true });
});

function put(rel: string, text: string, mode = 0o600): string {
  const path = join(home, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, { mode });
  chmodSync(path, mode);
  return path;
}

function mcp(target: McpClientTarget, command?: string) {
  return installMcpClientConfigs({
    baseDir: home,
    targets: [target],
    ...(command ? { command } : {}),
  });
}

/** Lines that open the salidium server table or define it as an inline value, outside strings. */
function salidiumTomlDefinitions(text: string): string[] {
  const out: string[] = [];
  let parent = '';
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    const header = /^\[\s*([^\]]+?)\s*\]/.exec(line);
    if (header) {
      parent = (header[1] ?? '').replace(/["'\s]/g, '');
      if (parent === 'mcp_servers.salidium') out.push(line);
      continue;
    }
    const key = /^((?:[A-Za-z0-9_-]+|"[^"]*"|\.)+)\s*=/.exec(line)?.[1]?.replace(/["'\s]/g, '');
    if (!key) continue;
    const full = parent ? `${parent}.${key}` : key;
    if (full === 'mcp_servers.salidium' || full === 'mcp_servers.salidium.command') {
      if (parent !== 'mcp_servers.salidium') out.push(line);
    }
  }
  return out;
}

function cli(args: string[], env: Record<string, string> = {}, input = '', cwd = base) {
  return spawnSync(process.execPath, ['--conditions=development', CLI_MAIN, ...args], {
    cwd,
    input,
    encoding: 'utf8',
    timeout: 18_000,
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: home,
      TMPDIR: base,
      SALIDIUM_HOME: join(base, 'salidium'),
      CLAUDE_CONFIG_DIR: join(base, 'claude-config'),
      CODEX_HOME: join(base, 'codex-home'),
      XDG_DATA_HOME: join(base, 'xdg'),
      SALIDIUM_PORT: '0',
      SALIDIUM_HISTORY_DAYS: '0',
      SALIDIUM_EXPLAINER: 'off',
      ...env,
    },
  });
}

function git(repo: string, ...args: string[]): string {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: 'pipe' });
}

function makeRepo(files: Record<string, string>): string {
  const repo = join(base, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, rel)), { recursive: true });
    writeFileSync(join(repo, rel), text);
  }
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '--no-verify', '-m', 'init');
  return repo;
}

/** Commits one new file with a stub `salidium` on PATH and reports git's exit code. */
function commitWithStub(repo: string, stubExit: number) {
  const bin = join(base, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'salidium'), `#!/bin/sh\nexit ${stubExit}\n`, { mode: 0o755 });
  writeFileSync(join(repo, `f${Date.now()}.txt`), 'x\n');
  git(repo, 'add', '-A');
  return spawnSync('git', ['-C', repo, 'commit', '-q', '-m', 'change'], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
  });
}

describe('mcp install: JSON clients', () => {
  it('ATK-INST-01: keeps env and extra keys of an existing salidium server entry', () => {
    const path = put(
      '.claude.json',
      JSON.stringify({
        mcpServers: {
          salidium: {
            type: 'stdio',
            command: '/opt/custom/salidium',
            args: ['mcp'],
            env: { SALIDIUM_HOME: '/data/salidium' },
          },
        },
      }),
    );
    expect(mcp('claude-code').ok).toBe(true);
    const after = JSON.parse(readFileSync(path, 'utf8')).mcpServers.salidium;
    expect(after.env).toEqual({ SALIDIUM_HOME: '/data/salidium' });
  });

  it('ATK-INST-02: refuses a mcpServers value of the wrong type instead of replacing it', () => {
    const before = JSON.stringify({ mcpServers: [{ name: 'mine', command: 'keep-me' }] });
    const path = put('.cursor/mcp.json', before);
    mcp('cursor');
    expect(readFileSync(path, 'utf8')).toContain('keep-me');
  });

  it('ATK-INST-03: keeps every unrelated key and server of a realistic config', () => {
    const original = {
      numStartups: 41,
      projects: { '/work/a': { allowedTools: ['Bash(ls)'], mcpServers: { x: { command: 'x' } } } },
      mcpServers: { github: { command: 'gh-mcp', env: { A: 'b' } } },
      oauthAccount: { id: 'u' },
    };
    const path = put('.claude.json', JSON.stringify(original));
    expect(mcp('claude-code').ok).toBe(true);
    const after = JSON.parse(readFileSync(path, 'utf8'));
    expect(after.mcpServers.salidium).toEqual({ command: 'salidium', args: ['mcp'] });
    delete after.mcpServers.salidium;
    expect(after).toEqual(original);
  });

  it('ATK-INST-04: refuses malformed, commented, non-object and polluted JSON byte for byte', () => {
    const bad = [
      '{"mcpServers": {',
      '// comment\n{"mcpServers": {}}',
      '[]',
      '"text"',
      '{"__proto__": {"x": 1}}',
      '{"mcpServers": {"a": {"constructor": {"x": 1}}}}',
      `${String.fromCharCode(0xfeff)}{}`,
    ];
    for (const text of bad) {
      const path = put('.cursor/mcp.json', text);
      expect(mcp('cursor').ok, text).toBe(false);
      expect(readFileSync(path, 'utf8')).toBe(text);
    }
  });

  // People link these files to a folder of dotfiles, so a link is followed and never replaced.
  it('ATK-INST-05: writes through links without replacing them, and refuses a dangling one', () => {
    const file = join(base, 'dotfiles.json');
    const link = join(home, '.claude.json');
    writeFileSync(file, '{"keep": true}');
    symlinkSync(file, link);
    expect(mcp('claude-code').ok).toBe(true);
    expect(readlinkSync(link)).toBe(file);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      keep: true,
      mcpServers: { salidium: { command: 'salidium', args: ['mcp'] } },
    });
    rmSync(link);
    symlinkSync(join(base, 'not-there.json'), link);
    expect(mcp('claude-code').ok).toBe(false);
    expect(existsSync(join(base, 'not-there.json'))).toBe(false);
    const outside = join(base, 'outside');
    mkdirSync(outside);
    symlinkSync(outside, join(home, '.cursor'));
    expect(mcp('cursor').ok).toBe(true);
    expect(readlinkSync(join(home, '.cursor'))).toBe(outside);
    expect(readdirSync(outside)).toEqual(['mcp.json']);
    symlinkSync(join(base, 'no-folder'), join(home, '.gemini'));
    expect(mcp('antigravity').ok).toBe(false);
    expect(existsSync(join(base, 'no-folder'))).toBe(false);
  });

  it('ATK-INST-06: a write that cannot finish leaves the original and no temporary file', () => {
    const path = put('.cursor/mcp.json', '{"mcpServers": {"a": {"command": "a"}}}');
    const before = readFileSync(path, 'utf8');
    chmodSync(dirname(path), 0o500);
    try {
      expect(mcp('cursor').ok).toBe(false);
    } finally {
      chmodSync(dirname(path), 0o700);
    }
    expect(readFileSync(path, 'utf8')).toBe(before);
    expect(readdirSync(dirname(path))).toEqual(['mcp.json']);
  });

  it('ATK-INST-07: new and replaced configs are private and dry run writes nothing', () => {
    const report = installMcpClientConfigs({
      baseDir: home,
      dryRun: true,
      installGuardrails: true,
    });
    expect(report.ok).toBe(true);
    expect(readdirSync(home)).toEqual([]);
    put('.claude.json', '{}', 0o644);
    expect(installMcpClientConfigs({ baseDir: home, installGuardrails: true }).ok).toBe(true);
    for (const rel of [
      '.claude.json',
      '.cursor/mcp.json',
      '.codex/config.toml',
      '.gemini/antigravity/mcp_config.json',
      '.claude/settings.json',
      '.codex/hooks.json',
    ]) {
      expect(lstatSync(join(home, rel)).mode & 0o777, rel).toBe(0o600);
    }
  });

  it('ATK-INST-08: rejects shell metacharacters in --command for both installers', () => {
    for (const command of ['salidium; id', 'a b', '$(id)', 'x"y', 'a\nb', '`id`', '']) {
      const report = installMcpClientConfigs({
        baseDir: home,
        targets: ['claude-code', 'codex'],
        command,
        installGuardrails: true,
      });
      expect(report.ok, JSON.stringify(command)).toBe(false);
      expect(installAgentGuardrailHooks({ baseDir: home, command }).ok).toBe(false);
    }
    expect(readdirSync(home)).toEqual([]);
  });

  it('ATK-INST-09: leaves a backup before it rewrites a file it does not own', () => {
    // `install-hooks` writes `<file>.salidium-backup` first; this installer edits ~/.claude.json,
    // which holds far more than Salidium's entry.
    put('.claude.json', '{"projects": {"/work": {"history": ["a"]}}}');
    expect(mcp('claude-code').ok).toBe(true);
    expect(readdirSync(home).filter((n) => n.startsWith('.claude.json')).length).toBeGreaterThan(1);
  });

  it('ATK-INST-10: does not change numbers it does not own', () => {
    const path = put('.claude.json', '{"accountId": 9007199254740993, "mcpServers": {}}');
    expect(mcp('claude-code').ok).toBe(true);
    expect(readFileSync(path, 'utf8')).toContain('9007199254740993');
  });
});

describe('mcp install: Codex TOML', () => {
  const variants: Array<[string, string]> = [
    ['11a quoted key', '[mcp_servers."salidium"]\ncommand = "old"\nargs = ["mcp"]\n'],
    ['11b trailing comment', '[mcp_servers.salidium] # mine\ncommand = "old"\nargs = ["mcp"]\n'],
    ['11c inner spaces', '[ mcp_servers . salidium ]\ncommand = "old"\nargs = ["mcp"]\n'],
    ['11d inline table', '[mcp_servers]\nsalidium = { command = "old", args = ["mcp"] }\n'],
    ['11e dotted keys', 'mcp_servers.salidium.command = "old"\nmcp_servers.salidium.args = []\n'],
  ];
  it.each(variants)('ATK-INST-%s: never defines the salidium table twice', (_id, text) => {
    const path = put('.codex/config.toml', text);
    mcp('codex');
    const after = readFileSync(path, 'utf8');
    expect(salidiumTomlDefinitions(after), after).toHaveLength(1);
  });

  it('ATK-INST-12: keeps extra keys of an existing salidium table', () => {
    const path = put(
      '.codex/config.toml',
      '[mcp_servers.salidium]\ncommand = "/opt/custom/salidium"\nargs = ["mcp"]\nstartup_timeout_sec = 40\nenv = { SALIDIUM_HOME = "/data" }\n',
    );
    mcp('codex');
    const after = readFileSync(path, 'utf8');
    expect(after).toContain('startup_timeout_sec = 40');
    expect(after).toContain('SALIDIUM_HOME = "/data"');
  });

  it('ATK-INST-13: keeps blank lines inside a multi-line string elsewhere in the file', () => {
    const body = 'developer_instructions = """\nfirst\n\n\n\nsecond\n"""\n';
    const path = put(
      '.codex/config.toml',
      `${body}\n[mcp_servers.salidium]\ncommand = "old"\nargs = ["mcp"]\n`,
    );
    mcp('codex');
    expect(readFileSync(path, 'utf8')).toContain('first\n\n\n\nsecond');
  });

  it('ATK-INST-14: keeps the comment that introduces the next table', () => {
    const path = put(
      '.codex/config.toml',
      '[mcp_servers.salidium]\ncommand = "old"\nargs = ["mcp"]\n\n# do not touch: production profile\n[profiles.prod]\nmodel = "m"\n',
    );
    mcp('codex');
    expect(readFileSync(path, 'utf8')).toContain('# do not touch: production profile');
  });

  it('ATK-INST-15: keeps a following table whose header has a trailing comment', () => {
    const path = put(
      '.codex/config.toml',
      '[mcp_servers.salidium]\ncommand = "old"\nargs = ["mcp"]\n\n[mcp_servers.github] # work account\ncommand = "gh-mcp"\n\n[profiles.prod]\nmodel = "m"\n',
    );
    mcp('codex');
    const after = readFileSync(path, 'utf8');
    expect(after).toContain('gh-mcp');
    expect(after).toContain('[profiles.prod]');
  });

  it('ATK-INST-16: does not mistake a nested array line for a table header', () => {
    const path = put(
      '.codex/config.toml',
      '[mcp_servers.salidium]\ncommand = "old"\nmatrix = [\n  ["a"]\n]\n\n[profiles.prod]\nmodel = "m"\n',
    );
    mcp('codex');
    const lines = readFileSync(path, 'utf8')
      .split('\n')
      .map((l) => l.trim());
    // Either the whole key survives or none of it does; an orphan `["a"]` line is invalid TOML.
    expect(lines.includes('["a"]')).toBe(lines.includes('matrix = ['));
  });

  it('ATK-INST-17: does not edit a header lookalike inside a multi-line string', () => {
    const doc = 'notes = """\nExample:\n[mcp_servers.salidium]\ncommand = "example"\n"""\n';
    const path = put('.codex/config.toml', doc);
    mcp('codex');
    expect(readFileSync(path, 'utf8').startsWith(doc)).toBe(true);
  });

  it('ATK-INST-18: refuses corrupt TOML, as the installer header promises', () => {
    const bad = 'model = "unterminated\n[broken\nkey == 1\n';
    const path = put('.codex/config.toml', bad);
    const report = mcp('codex');
    expect(readFileSync(path, 'utf8')).toBe(bad);
    expect(report.ok).toBe(false);
  });

  it('ATK-INST-19: a second install changes nothing', () => {
    const path = put('.codex/config.toml', 'model = "m"\n\n[profiles.a]\nmodel = "b"\n');
    mcp('codex');
    const first = readFileSync(path, 'utf8');
    expect(mcp('codex').entries[0]?.status).toBe('unchanged');
    expect(readFileSync(path, 'utf8')).toBe(first);
    expect(first.startsWith('model = "m"\n\n[profiles.a]\nmodel = "b"\n')).toBe(true);
  });
});

describe('mcp install: where it writes and how to undo it', () => {
  it('ATK-INST-20: honours CODEX_HOME and CLAUDE_CONFIG_DIR', () => {
    const run = cli(['mcp', 'install', 'all', '--with-guardrails', '--json']);
    expect(run.status, run.stderr).toBe(0);
    expect(existsSync(join(home, '.codex')), 'wrote to ~/.codex despite CODEX_HOME').toBe(false);
    expect(existsSync(join(home, '.claude')), 'wrote to ~/.claude despite CLAUDE_CONFIG_DIR').toBe(
      false,
    );
  });

  it('ATK-INST-21: has an uninstall that removes the entries it added', () => {
    expect(cli(['mcp', 'install', 'all', `--config-dir=${home}`]).status).toBe(0);
    expect(readFileSync(join(home, '.claude.json'), 'utf8')).toContain('salidium');
    cli(['mcp', 'uninstall', 'all', `--config-dir=${home}`]);
    expect(readFileSync(join(home, '.claude.json'), 'utf8')).not.toContain('salidium');
    expect(readFileSync(join(home, '.codex/config.toml'), 'utf8')).not.toContain('salidium');
  });
});

describe('agent guardrail hooks', () => {
  const settings = {
    model: 'opus',
    permissions: { allow: ['Bash(ls)'] },
    hooks: {
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'my-guard' }] }],
      Stop: [{ hooks: [{ type: 'command', command: 'my-stop' }] }],
    },
  };

  it('ATK-INST-22: install then uninstall returns settings to the same content', () => {
    const path = put('.claude/settings.json', JSON.stringify(settings, null, 2));
    expect(installAgentGuardrailHooks({ baseDir: home, targets: ['claude-code'] }).ok).toBe(true);
    expect(readFileSync(path, 'utf8')).toContain('salidium hook run claude-code');
    installAgentGuardrailHooks({ baseDir: home, targets: ['claude-code'], uninstall: true });
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(settings);
  });

  it('ATK-INST-23: keeps a user hook added inside the managed group', () => {
    const path = put('.claude/settings.json', '{}');
    installAgentGuardrailHooks({ baseDir: home, targets: ['claude-code'] });
    const cur = JSON.parse(readFileSync(path, 'utf8'));
    cur.hooks.PreToolUse[0].hooks.push({ type: 'command', command: 'my-own-guard' });
    writeFileSync(path, JSON.stringify(cur));
    installAgentGuardrailHooks({ baseDir: home, targets: ['claude-code'] });
    expect(readFileSync(path, 'utf8')).toContain('my-own-guard');
    installAgentGuardrailHooks({ baseDir: home, targets: ['claude-code'], uninstall: true });
    expect(JSON.parse(readFileSync(path, 'utf8')).hooks.PreToolUse).toEqual([
      {
        matcher: cur.hooks.PreToolUse[0].matcher,
        hooks: [{ type: 'command', command: 'my-own-guard' }],
      },
    ]);
  });

  it.each([
    ['24a', { PreToolUse: { matcher: 'Bash', hooks: [{ type: 'command', command: 'keep-me' }] } }],
    ['24b', [{ type: 'command', command: 'keep-me' }]],
  ])(
    'ATK-INST-%s: refuses a hooks value of the wrong type instead of replacing it',
    (_id, hooks) => {
      const before = JSON.stringify({ hooks });
      const path = put('.claude/settings.json', before);
      for (const uninstall of [false, true]) {
        const report = installAgentGuardrailHooks({
          baseDir: home,
          targets: ['claude-code'],
          uninstall,
        });
        expect(report.ok).toBe(uninstall);
        expect(readFileSync(path, 'utf8')).toBe(before);
      }
    },
  );

  // Recording and the guardrail are two features in one file, each with its own command.
  it('ATK-INST-41: `uninstall-hooks` names the guardrail that it leaves, and how to remove it', () => {
    const file = join(base, 'claude-config', 'settings.json');
    mkdirSync(dirname(file));
    writeFileSync(file, '{}');
    expect(cli(['hook', 'install', 'claude-code']).status).toBe(0);
    installClaudeCodeHooks(home, join(base, 'salidium'), false, {
      CLAUDE_CONFIG_DIR: dirname(file),
    });
    expect(readFileSync(file, 'utf8')).toContain('relay.sh');
    const { stdout } = cli(['uninstall-hooks', 'claude-code']);
    expect(readFileSync(file, 'utf8')).not.toContain('relay.sh');
    expect(readFileSync(file, 'utf8')).toContain('salidium hook run');
    expect(stdout).toContain('`npx salidium hook uninstall claude-code` removes it');
    cli(['hook', 'uninstall', 'claude-code']);
    expect(readFileSync(file, 'utf8')).toBe('{}\n');
    expect(cli(['uninstall-hooks', 'claude-code']).stdout).not.toContain('guardrail');
  }, 60_000);

  it('ATK-INST-25: refuses symlinked settings and corrupt JSON without touching them', () => {
    const victim = join(base, 'victim.json');
    writeFileSync(victim, '{"keep": true}');
    mkdirSync(join(home, '.claude'));
    symlinkSync(victim, join(home, '.claude/settings.json'));
    const corrupt = put('.codex/hooks.json', '{"hooks": ');
    for (const uninstall of [false, true]) {
      const report = installAgentGuardrailHooks({ baseDir: home, uninstall });
      expect(report.ok).toBe(false);
      expect(report.entries.map((e) => e.status)).toEqual(['refused', 'refused']);
    }
    expect(readFileSync(victim, 'utf8')).toBe('{"keep": true}');
    expect(readFileSync(corrupt, 'utf8')).toBe('{"hooks": ');
  });

  const violating = "import { q } from '../db/q.mjs';\nexport const v = q;\n";
  const layered = {
    'src/ui/view.mjs': 'export const v = 1;\n',
    'src/db/q.mjs': 'export const q = 1;\n',
    '.salidium/invariants.json': JSON.stringify([
      {
        id: 'ui-no-db',
        kind: 'layer-boundary',
        fromPrefix: 'src/ui',
        forbiddenTargetPrefixes: ['src/db'],
      },
    ]),
  };

  /** Runs the installed command line the way Claude Code does: in a shell, with the edit on stdin. */
  function guardrail(repo: string, content: string) {
    installAgentGuardrailHooks({ baseDir: home, targets: ['claude-code'] });
    const file = JSON.parse(readFileSync(join(home, '.claude/settings.json'), 'utf8'));
    const command: string = file.hooks.PreToolUse[0].hooks[0].command;
    const bin = join(base, 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      join(bin, 'salidium'),
      `#!/bin/sh\nexec '${process.execPath}' --conditions=development '${CLI_MAIN}' "$@"\n`,
      { mode: 0o755 },
    );
    return spawnSync('/bin/sh', ['-c', command], {
      cwd: repo,
      encoding: 'utf8',
      timeout: 18_000,
      env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, SALIDIUM_HOME: join(base, 'salidium') },
      input: JSON.stringify({
        hook_event_name: 'PreToolUse',
        tool_name: 'Write',
        cwd: repo,
        tool_input: { file_path: join(repo, 'src/ui/view.mjs'), content },
      }),
    });
  }

  it('ATK-INST-26: the PreToolUse guardrail exits 2, the code that blocks a tool call', () => {
    const run = guardrail(makeRepo(layered), violating);
    expect(run.stderr).toContain('ui-no-db');
    expect(run.status).toBe(2);
  });

  it('ATK-INST-27: the PreToolUse guardrail judges the proposed edit, not the old file', () => {
    const repo = makeRepo(layered);
    const view = join(repo, 'src/ui/view.mjs');
    writeFileSync(view, violating);
    const repair = guardrail(repo, layered['src/ui/view.mjs']);
    expect(repair.status, `an edit that repairs the file was stopped\n${repair.stderr}`).toBe(0);
    expect(readFileSync(view, 'utf8')).toBe(violating);
  });

  /** The command that the installed git hook starts, with what git writes to it. */
  const gate = (repo: string, args: string[], stdin = '') =>
    cli(['hook', 'run', ...args], {}, stdin, repo);
  const head = (repo: string) => git(repo, 'rev-parse', 'HEAD').trim();
  const pushed = (repo: string, before: string) =>
    `refs/heads/main ${head(repo)} refs/heads/main ${before}\n`;

  it('ATK-INST-28: the pre-commit gate judges what is staged', () => {
    const repo = makeRepo(layered);
    writeFileSync(join(repo, 'src/ui/view.mjs'), violating);
    const unstaged = gate(repo, ['pre-commit']);
    expect(unstaged.status, `control: nothing is staged\n${unstaged.stderr}`).toBe(0);
    git(repo, 'add', '-A');
    writeFileSync(join(repo, 'src/ui/view.mjs'), layered['src/ui/view.mjs']);
    const staged = gate(repo, ['pre-commit']);
    expect(staged.status, 'staged violation passed the gate').toBe(GATE_FIRED);
    expect(staged.stderr).toContain('ui-no-db');
  });

  it('ATK-INST-29: the pre-push gate judges the commits being pushed', () => {
    const repo = makeRepo(layered);
    const before = head(repo);
    writeFileSync(join(repo, 'src/ui/view.mjs'), violating);
    git(repo, 'commit', '-q', '-am', 'violation');
    writeFileSync(join(repo, 'src/ui/view.mjs'), layered['src/ui/view.mjs']);
    const run = gate(repo, ['pre-push'], pushed(repo, before));
    expect(run.status, 'committed violation passed the gate').toBe(GATE_FIRED);
    expect(run.stderr).toContain('ui-no-db');
  });

  it('ATK-INST-40: the pre-push risk gate judges the risk of the commits being pushed', () => {
    const repo = makeRepo({
      'src/a.mjs': "import { b } from './b.mjs';\nexport const a = () => b;\n",
      'src/b.mjs': 'export const b = 1;\n',
      'server.mjs':
        "import express from 'express';\nconst app = express();\napp.get('/x', (_q, r) => r.end());\n",
    });
    const before = head(repo);
    writeFileSync(
      join(repo, 'server.mjs'),
      "import express from 'express';\nimport { execSync } from 'node:child_process';\nconst app = express();\napp.get('/y', (q, r) => r.end(execSync(q.query.cmd)));\n",
    );
    writeFileSync(
      join(repo, 'src/b.mjs'),
      "import { a } from './a.mjs';\nexport const b = () => a;\n",
    );
    git(repo, 'commit', '-q', '-am', 'risky');
    const run = gate(repo, ['pre-push', '--fail-on-risk=high'], pushed(repo, before));
    expect(run.stderr).toContain('The risk is high');
    expect(run.status, 'a risky change passes once committed').toBe(GATE_FIRED);
  });
});

describe('git hook installer', () => {
  const hookOf = (repo: string) => join(repo, '.git/hooks/pre-commit');
  function userHook(repo: string, text: string, mode = 0o755): string {
    mkdirSync(dirname(hookOf(repo)), { recursive: true });
    writeFileSync(hookOf(repo), text);
    chmodSync(hookOf(repo), mode);
    return hookOf(repo);
  }
  const install = (repo: string, uninstall = false) =>
    installGitHooks({ repoRoot: repo, hooks: ['pre-commit'], uninstall });

  it('ATK-INST-30: a plain shell hook survives install and uninstall unchanged', () => {
    const repo = makeRepo({ 'a.txt': 'a\n' });
    const text = '#!/bin/sh\nset -e\necho checking\n';
    const path = userHook(repo, text);
    expect(install(repo).ok).toBe(true);
    expect(commitWithStub(repo, GATE_FIRED).status).not.toBe(0);
    expect(commitWithStub(repo, 0).status).toBe(0);
    expect(install(repo, true).ok).toBe(true);
    expect(readFileSync(path, 'utf8')).toBe(text);
  });

  it('ATK-INST-31: does not append shell to a Python hook and break every commit', () => {
    const repo = makeRepo({ 'a.txt': 'a\n' });
    userHook(repo, '#!/usr/bin/env python3\nimport sys\nsys.exit(0)\n');
    expect(commitWithStub(repo, 0).status, 'control: hook works before install').toBe(0);
    install(repo);
    const run = commitWithStub(repo, 0);
    expect(run.status, run.stderr).toBe(0);
  });

  it.each([
    ['32a exit 0', '#!/bin/sh\necho ok\nexit 0\n'],
    ['32b exec', '#!/bin/sh\nexec true\n'],
  ])(
    'ATK-INST-%s: a hook that ends early does not leave a dead gate reported as installed',
    (_id, text) => {
      const repo = makeRepo({ 'a.txt': 'a\n' });
      userHook(repo, text);
      const report = install(repo);
      const blocked = commitWithStub(repo, GATE_FIRED).status !== 0;
      expect(blocked || !report.ok, 'installer said ok, but the gate never runs').toBe(true);
    },
  );

  it('ATK-INST-33: does not switch on a hook the user had disabled', () => {
    const repo = makeRepo({ 'a.txt': 'a\n' });
    const marker = join(base, 'disabled-hook-ran');
    const path = userHook(repo, `#!/bin/sh\ntouch '${marker}'\n`, 0o644);
    const report = install(repo);
    commitWithStub(repo, 0);
    expect(existsSync(marker)).toBe(false);
    expect(report.ok, 'installer said ok, but the gate never runs').toBe(false);

    chmodSync(path, 0o755);
    expect(install(repo).ok).toBe(true);
    chmodSync(path, 0o644);
    expect(gitHookStates(repo)[0]?.state).toBe('switched off');
    expect(install(repo).ok).toBe(false);
    expect(install(repo, true).entries[0]?.status).toBe('removed');
    expect(lstatSync(path).mode & 0o777).toBe(0o644);
    expect(existsSync(marker)).toBe(false);
  });

  it('ATK-INST-33b: switches its own hook on again, which holds nothing else', () => {
    const repo = makeRepo({ 'a.txt': 'a\n' });
    install(repo);
    chmodSync(hookOf(repo), 0o644);
    expect(commitWithStub(repo, GATE_FIRED).status, 'control: git leaves it out').toBe(0);
    expect(install(repo).entries[0]).toMatchObject({
      status: 'updated',
      reason: 'it was switched off, and is switched on again',
    });
    expect(commitWithStub(repo, GATE_FIRED).status).not.toBe(0);
  });

  it('ATK-INST-34: keeps the mode of an existing hook', () => {
    const repo = makeRepo({ 'a.txt': 'a\n' });
    const path = userHook(repo, '#!/bin/sh\ntrue\n', 0o755);
    install(repo);
    install(repo, true);
    expect(lstatSync(path).mode & 0o777).toBe(0o755);
  });

  it('ATK-INST-35: a global core.hooksPath does not put one repository gate in every repository', () => {
    const repo = makeRepo({ 'a.txt': 'a\n' });
    const shared = join(base, 'shared-hooks');
    mkdirSync(shared);
    writeFileSync(join(base, 'gitconfig'), `[core]\n\thooksPath = ${shared}\n`);
    install(repo);
    expect(readdirSync(shared)).toEqual([]);
  });

  it('ATK-INST-36: a hostile repository core.hooksPath cannot make it write outside', () => {
    const repo = makeRepo({ 'a.txt': 'a\n' });
    const outside = join(base, 'outside', 'deep');
    git(repo, 'config', 'core.hooksPath', outside);
    install(repo);
    expect(existsSync(join(outside, 'pre-commit'))).toBe(false);
  });

  it('ATK-INST-37: uninstall removes the block even if user text mentions the end marker', () => {
    const repo = makeRepo({ 'a.txt': 'a\n' });
    const text = '#!/bin/sh\n# note: the block ends at # <<< salidium-gate <<<\necho ok\n';
    const path = userHook(repo, text);
    install(repo);
    install(repo);
    const once = readFileSync(path, 'utf8').split('salidium hook run').length - 1;
    install(repo, true);
    expect({ blocks: once, left: readFileSync(path, 'utf8') }).toEqual({ blocks: 1, left: text });
  });

  it('ATK-INST-38: refuses a symlinked hook file', () => {
    const repo = makeRepo({ 'a.txt': 'a\n' });
    const victim = join(base, 'victim.sh');
    writeFileSync(victim, 'keep\n');
    mkdirSync(join(repo, '.git/hooks'), { recursive: true });
    rmSync(hookOf(repo), { force: true });
    symlinkSync(victim, hookOf(repo));
    expect(install(repo).ok).toBe(false);
    expect(install(repo, true).ok).toBe(false);
    expect(readFileSync(victim, 'utf8')).toBe('keep\n');
  });

  it('ATK-INST-39: refuses a symlinked hooks folder, as the installer header promises', () => {
    const repo = makeRepo({ 'a.txt': 'a\n' });
    const outside = join(base, 'outside');
    mkdirSync(outside);
    rmSync(join(repo, '.git/hooks'), { recursive: true, force: true });
    symlinkSync(outside, join(repo, '.git/hooks'));
    const report = install(repo);
    expect(readdirSync(outside)).toEqual([]);
    expect(report.ok).toBe(false);
  });
});
