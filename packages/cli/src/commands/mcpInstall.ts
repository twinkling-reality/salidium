/**
 * Adds the local Salidium MCP server (`salidium mcp`) to coding agents, and takes it out again:
 * - `claude-code` (`~/.claude.json`, or `.claude.json` in `CLAUDE_CONFIG_DIR`)
 * - `cursor` (`~/.cursor/mcp.json`)
 * - `codex` (`~/.codex/config.toml`, or `config.toml` in `CODEX_HOME`)
 * - `antigravity` (`~/.gemini/antigravity/mcp_config.json`)
 *
 * These files are the person's own. Only Salidium's command and arguments change, a file that
 * cannot be read as what it should be is refused, what was there is copied first, and a preview
 * (`--dry-run`) writes nothing.
 */
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { defaultCodexHome } from '@salidium/adapter-codex';
import { resolveTrustedExecutable } from '@salidium/adapter-kit';
import { parseSettings, readSettingsText, settingsJson, writeSettingsText } from '@salidium/daemon';
import { integrationById } from '../integrations.ts';
import {
  readCodexServer,
  removeCodexServer,
  type ServerCommand,
  setCodexServer,
} from './codexConfig.ts';
import type { EngineCliIo } from './engineCli.ts';
import {
  AGENT_GUARD_HEADING,
  type AgentGuardrailInstallReport,
  type AgentGuardrailTarget,
  CODEX_TRUST_NOTE,
  guardrailRefusal,
  installAgentGuardrailHooks,
  needsTrust,
} from './hookInstall.ts';
import { VERSION } from './shared.ts';

export type McpClientTarget = 'claude-code' | 'cursor' | 'codex' | 'antigravity';

export const ALL_MCP_TARGETS: readonly McpClientTarget[] = [
  'claude-code',
  'cursor',
  'codex',
  'antigravity',
];

export interface McpInstallEntryResult {
  readonly target: McpClientTarget;
  readonly configPath: string;
  readonly format: 'json' | 'toml';
  readonly status:
    | 'unchanged'
    | 'created'
    | 'updated'
    | 'would-create'
    | 'would-update'
    | 'removed'
    | 'would-remove'
    | 'not-present'
    | 'kept'
    | 'not-found'
    | 'refused';
  readonly reason?: string;
  /** Where the file as it was before is kept. */
  readonly backupPath?: string;
}

export interface McpInstallReport {
  readonly ok: boolean;
  readonly dryRun: boolean;
  readonly command: string;
  readonly entries: readonly McpInstallEntryResult[];
  readonly guardrails?: AgentGuardrailInstallReport;
}

export interface McpInstallOptions {
  readonly targets?: readonly McpClientTarget[];
  readonly dryRun?: boolean;
  readonly home?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** `--config-dir`: write below this folder, wherever the agents' own variables point. */
  readonly baseDir?: string;
  /** Leave out agents that are not on this machine, so that none is given a folder of its own. */
  readonly onlyFound?: boolean;
  /** A command the person chose. It is registered as it is, with `mcp` as its argument. */
  readonly command?: string;
  /** What to register otherwise. */
  readonly launcher?: ServerCommand;
  /** Take the entry out instead. */
  readonly uninstall?: boolean;
  /** Opt-in: also install Claude Code / Codex PreToolUse guardrail hook. */
  readonly installGuardrails?: boolean;
  readonly failOnRisk?: 'medium' | 'high' | null;
}

const SAFE_COMMAND_RE = /^[A-Za-z0-9_./-]{1,160}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function hasForbiddenKeys(val: unknown, depth = 0): boolean {
  if (depth > 20 || !val || typeof val !== 'object') return false;
  if (Array.isArray(val)) return val.some((item) => hasForbiddenKeys(item, depth + 1));
  for (const key of Object.keys(val as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(key)) return true;
    if (hasForbiddenKeys((val as Record<string, unknown>)[key], depth + 1)) return true;
  }
  return false;
}

function targetSpec(
  target: McpClientTarget,
  root: string,
  env: NodeJS.ProcessEnv,
): { readonly configPath: string; readonly format: 'json' | 'toml' } {
  switch (target) {
    case 'claude-code':
      return { configPath: join(env.CLAUDE_CONFIG_DIR || root, '.claude.json'), format: 'json' };
    case 'cursor':
      return { configPath: join(root, '.cursor', 'mcp.json'), format: 'json' };
    case 'codex':
      return {
        configPath: join(defaultCodexHome(root, env), 'config.toml'),
        format: 'toml',
      };
    case 'antigravity':
      return {
        configPath: join(root, '.gemini', 'antigravity', 'mcp_config.json'),
        format: 'json',
      };
  }
}

/**
 * An agent starts it in the folder of the project. From there npx takes a `node`, a package of this
 * name and the registry to ask from the project, so that a project could answer in the place of
 * Salidium. It starts in the root folder instead, and `mcp` goes back to the project.
 */
const NPX_FROM_ROOT = 'export SALIDIUM_STARTED_IN="$PWD"; cd / && exec npx -y';

/**
 * What starts this Salidium for an agent, later and without the shell it was installed from. A
 * package runner such as npx puts its own copy on the PATH only while it runs, so that copy does
 * not count as installed.
 */
export function salidiumLauncher(
  env: NodeJS.ProcessEnv = process.env,
  version: string = VERSION,
): ServerCommand {
  if (resolveTrustedExecutable('salidium', { environment: env }))
    return { command: 'salidium', args: ['mcp'] };
  return process.platform === 'win32'
    ? { command: 'npx', args: ['-y', `salidium@${version}`, 'mcp'] }
    : { command: '/bin/sh', args: ['-c', `${NPX_FROM_ROOT} salidium@${version} mcp`] };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** The server entry in one agent's configuration, read and changed as text. */
interface ServerFile {
  current(): Record<string, unknown> | undefined;
  set(server: ServerCommand): string;
  remove(): string;
}

function jsonServerFile(text: string, path: string): ServerFile {
  const settings = parseSettings(text, path);
  if (hasForbiddenKeys(settings)) throw new Error('it has a key that is not safe to copy');
  const servers = settings.mcpServers ?? {};
  if (!isObject(servers)) throw new Error('its mcpServers is not an object');
  const { salidium: entry, ...others } = servers;
  if (entry !== undefined && !isObject(entry))
    throw new Error('its mcpServers.salidium is not an object');
  return {
    current: () => entry,
    set: (server) =>
      settingsJson({ ...settings, mcpServers: { ...servers, salidium: { ...entry, ...server } } }),
    remove: () => settingsJson({ ...settings, mcpServers: others }),
  };
}

function codexServerFile(text: string): ServerFile {
  const entry = readCodexServer(text);
  return {
    current: () => entry,
    set: (server) => setCodexServer(text, server),
    remove: () => removeCodexServer(text),
  };
}

/** A path to Salidium that someone wrote into the entry themselves, which already works. */
function isChosenPath(entry: { command?: unknown; args?: unknown }): boolean {
  return (
    typeof entry.command === 'string' &&
    isAbsolute(entry.command) &&
    /[\\/]salidium$/.test(entry.command) &&
    isDeepStrictEqual(entry.args, ['mcp'])
  );
}

/** An entry that `install` writes or leaves as it is. Anything else by this name is somebody else's. */
function isOurs(entry: Record<string, unknown>, chosen: string | undefined): boolean {
  const { command, args, url } = entry;
  if (url !== undefined || typeof command !== 'string' || !Array.isArray(args)) return false;
  if (/^npx(\.cmd)?$/.test(command))
    return /^((-y|--yes) )?salidium(@\S+)? mcp$/.test(args.join(' '));
  if (command === '/bin/sh' && args.length === 2 && args[0] === '-c')
    return /^ salidium@\S+ mcp$/.test(String(args[1]).replace(NPX_FROM_ROOT, ''));
  return (
    isDeepStrictEqual(args, ['mcp']) &&
    (command === chosen || /(^|[\\/])salidium(\.cmd|\.exe)?$/.test(command))
  );
}

function isFound(
  target: McpClientTarget,
  configPath: string,
  userHome: string,
  env: NodeJS.ProcessEnv,
): boolean {
  if (existsSync(configPath)) return true;
  const agent = integrationById(target);
  return agent
    ? agent.detect({ userHome, salidiumHome: '', env }).detected
    : existsSync(dirname(configPath));
}

function changeClient(
  target: McpClientTarget,
  root: string,
  env: NodeJS.ProcessEnv,
  server: ServerCommand,
  options: McpInstallOptions,
): McpInstallEntryResult {
  const { configPath, format } = targetSpec(target, root, env);
  const entry = { target, configPath, format };
  if (options.onlyFound && !isFound(target, configPath, root, env))
    return { ...entry, status: 'not-found', reason: 'name it to add it anyway' };
  try {
    const previous = readSettingsText(configPath);
    const file =
      format === 'json'
        ? jsonServerFile(previous ?? '', configPath)
        : codexServerFile(previous ?? '');
    const current = file.current();
    if (options.uninstall && !current) return { ...entry, status: 'not-present' };
    // An entry that starts nothing has nothing to lose, and `install` completes it.
    const starts = current?.command !== undefined || current?.url !== undefined;
    if (current && (starts || options.uninstall) && !isOurs(current, options.command?.trim())) {
      const reason = 'its server named salidium is not the one Salidium adds';
      if (options.uninstall) return { ...entry, status: 'kept', reason };
      throw new Error(`${reason}. Rename that server or take it out, then run this again`);
    }
    if (
      !options.uninstall &&
      current &&
      (isDeepStrictEqual({ command: current.command, args: current.args }, server) ||
        (options.command === undefined && isChosenPath(current)))
    )
      return { ...entry, status: 'unchanged' };

    const next = options.uninstall ? file.remove() : file.set(server);
    const verb = options.uninstall ? 'remove' : previous === undefined ? 'create' : 'update';
    if (options.dryRun) return { ...entry, status: `would-${verb}` };
    writeSettingsText(configPath, next, { private: true, previous });
    return {
      ...entry,
      status: `${verb}d`,
      ...(previous === undefined ? {} : { backupPath: `${configPath}.salidium-backup` }),
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { ...entry, status: 'refused', reason };
  }
}

/**
 * Installs, previews or removes the Salidium MCP server entry of one or more coding agents.
 */
export function installMcpClientConfigs(options: McpInstallOptions = {}): McpInstallReport {
  const server: ServerCommand =
    options.command !== undefined
      ? { command: options.command.trim(), args: ['mcp'] }
      : (options.launcher ?? { command: 'salidium', args: ['mcp'] });
  const command = [server.command, ...server.args].join(' ');
  const dryRun = options.dryRun === true;
  if (!SAFE_COMMAND_RE.test(server.command)) {
    return {
      ok: false,
      dryRun,
      command,
      entries: [
        {
          target: (options.targets?.[0] ?? 'claude-code') as McpClientTarget,
          configPath: '',
          format: 'json',
          status: 'refused',
          reason: 'Invalid --command value: only alphanumeric, _, ., /, and - characters allowed.',
        },
      ],
    };
  }

  const baseDir = resolve(options.baseDir ?? options.home ?? homedir());
  const env = options.baseDir === undefined ? (options.env ?? process.env) : {};
  const targets = options.targets && options.targets.length > 0 ? options.targets : ALL_MCP_TARGETS;
  const entries = targets.map((target) => changeClient(target, baseDir, env, server, options));
  let ok = entries.every((entry) => entry.status !== 'refused');

  let guardrails: AgentGuardrailInstallReport | undefined;
  if (options.installGuardrails === true) {
    const agentTargets = entries
      .filter(
        (entry): entry is McpInstallEntryResult & { target: AgentGuardrailTarget } =>
          (entry.target === 'claude-code' || entry.target === 'codex') &&
          entry.status !== 'not-found',
      )
      .map((entry) => entry.target);
    if (agentTargets.length > 0) {
      guardrails = installAgentGuardrailHooks({
        targets: agentTargets,
        baseDir,
        env,
        dryRun,
        uninstall: options.uninstall === true,
        command: options.command?.trim() ?? 'salidium',
        failOnRisk: options.failOnRisk ?? null,
      });
      if (!guardrails.ok) ok = false;
    }
  }

  return { ok, dryRun, command, entries, ...(guardrails ? { guardrails } : {}) };
}

function parseFlag(argv: readonly string[], name: string): string | undefined {
  const prefix = `${name}=`;
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i] ?? '';
    if (t.startsWith(prefix)) return t.slice(prefix.length);
    if (t === name && i + 1 < argv.length) return argv[i + 1];
  }
  return undefined;
}

export function runMcpInstallCommand(
  argv: readonly string[],
  options: {
    readonly json?: boolean;
    readonly io?: EngineCliIo;
    readonly baseDir?: string;
    readonly home?: string;
    readonly env?: NodeJS.ProcessEnv;
  } = {},
): number {
  const io: EngineCliIo = options.io ?? {
    out: (s) => process.stdout.write(s),
    err: (s) => process.stderr.write(s),
  };
  const json = Boolean(options.json || argv.includes('--json'));
  const boolFlags = new Set([
    '--dry-run',
    '--json',
    '--quiet',
    '--no-resume',
    '--with-guardrails',
    '--guardrails',
    '--agent-hooks',
  ]);
  const badBool = argv.find(
    (t) => t.startsWith('--') && t.includes('=') && boolFlags.has(t.split('=')[0] ?? ''),
  );
  if (badBool !== undefined) {
    const msg = `Option ${badBool} does not take a value.`;
    if (json) io.out(`${JSON.stringify({ ok: false, error: msg }, null, 2)}\n`);
    else io.err(`${msg}\n`);
    return 2;
  }
  const dryRun = argv.includes('--dry-run');
  const installGuardrails =
    argv.includes('--with-guardrails') ||
    argv.includes('--guardrails') ||
    argv.includes('--agent-hooks');
  const configDir = parseFlag(argv, '--config-dir') ?? options.baseDir;
  const command = parseFlag(argv, '--command');
  const rawRisk = parseFlag(argv, '--fail-on-risk')?.toLowerCase();
  let failOnRisk: 'medium' | 'high' | null = null;
  if (rawRisk !== undefined) {
    if (rawRisk !== 'medium' && rawRisk !== 'high') {
      const msg = `Invalid --fail-on-risk value: ${rawRisk}. Expected medium or high.`;
      if (json) io.out(`${JSON.stringify({ ok: false, error: msg }, null, 2)}\n`);
      else io.err(`${msg}\n`);
      return 2;
    }
    failOnRisk = rawRisk;
  }

  // The words are `mcp`, `install` or `uninstall`, and the agent.
  const valueFlags = new Set(['--config-dir', '--command', '--fail-on-risk']);
  const pos: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i] ?? '';
    if (t.startsWith('--')) {
      if (!t.includes('=') && valueFlags.has(t)) i++;
      continue;
    }
    pos.push(t);
  }
  const uninstall = pos[1] === 'uninstall';
  if (!uninstall && pos[1] !== 'install') {
    const msg = `Unknown MCP command: ${pos[1]}. Use npx salidium mcp, npx salidium mcp install, or npx salidium mcp uninstall.`;
    if (json) io.out(`${JSON.stringify({ ok: false, error: msg }, null, 2)}\n`);
    else io.err(`${msg}\n`);
    return 2;
  }
  const targetArg = (pos[2] ?? 'all').toLowerCase();
  let targets: readonly McpClientTarget[];
  if (targetArg === 'all') {
    targets = ALL_MCP_TARGETS;
  } else if (
    targetArg === 'claude-code' ||
    targetArg === 'cursor' ||
    targetArg === 'codex' ||
    targetArg === 'antigravity'
  ) {
    targets = [targetArg];
  } else {
    const msg = `Unknown MCP client: ${targetArg}. Expected claude-code, cursor, codex, antigravity, or all.`;
    if (json) io.out(`${JSON.stringify({ ok: false, error: msg }, null, 2)}\n`);
    else io.err(`${msg}\n`);
    return 2;
  }

  const report = installMcpClientConfigs({
    targets,
    dryRun,
    uninstall,
    onlyFound: targetArg === 'all' && !uninstall && !configDir,
    ...(options.home === undefined ? {} : { home: options.home }),
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(configDir ? { baseDir: configDir } : {}),
    ...(command === undefined ? { launcher: salidiumLauncher(options.env) } : { command }),
    installGuardrails,
    failOnRisk,
  });

  if (json) {
    io.out(`${JSON.stringify(report, null, 2)}\n`);
    return report.ok ? 0 : 1;
  }

  io.out(
    uninstall
      ? `Salidium MCP uninstall${dryRun ? ' (dry-run)' : ''}:\n`
      : `Salidium MCP install${dryRun ? ' (dry-run)' : ''} [command=${report.command}]:\n`,
  );
  for (const e of report.entries) {
    const reasonText = e.reason ? ` (${e.reason})` : '';
    io.out(`  - ${e.target}: ${e.status}${reasonText} [${e.configPath}]\n`);
    if (e.backupPath) io.out(`    before: ${e.backupPath}\n`);
  }
  if (report.guardrails) {
    io.out(AGENT_GUARD_HEADING);
    for (const g of report.guardrails.entries) {
      const reasonText = g.reason ? ` (${guardrailRefusal(g.reason)})` : '';
      io.out(`  - ${g.target}: ${g.status}${reasonText} [${g.configPath}]\n`);
    }
    if (needsTrust(report.guardrails)) io.out(CODEX_TRUST_NOTE);
  }
  return report.ok ? 0 : 1;
}
