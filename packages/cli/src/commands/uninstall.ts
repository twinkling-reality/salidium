import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { inspectQueue, readDaemonJson } from '@salidium/daemon';
import { type ProviderIntegration, providerIntegrations } from '../integrations.ts';
import { inspectMacOSService } from '../macosService.ts';
import type { CompanionCliIo } from './companion.ts';
import {
  type AgentGuardrailTarget,
  guardrailRefusal,
  installAgentGuardrailHooks,
} from './hookInstall.ts';
import { installMcpClientConfigs, type McpClientTarget } from './mcpInstall.ts';
import { serviceCommand } from './service.ts';
import {
  daemonLeft,
  type Presence,
  presenceOf,
  RUN_THIS_AGAIN,
  salidiumHome,
  setCollectionState,
  stopDaemon,
  VERSION,
} from './shared.ts';

/** What runs in the background, which tests replace: nothing here may reach a real login service. */
export interface BackgroundParts {
  serviceInstalled(): boolean;
  daemon(): Promise<Presence>;
  /** Stops all of it and removes the login service. Throws when something still runs. */
  remove(): Promise<void>;
}

export interface UninstallOptions {
  yes: boolean;
  userHome?: string;
  salidiumHome?: string;
  env?: NodeJS.ProcessEnv;
  background?: BackgroundParts;
}

/** Whether settings that cannot be parsed name Salidium. `undefined` when they cannot be read. */
function namesSalidium(path: string): boolean | undefined {
  try {
    return /salidium/i.test(readFileSync(path, 'latin1'));
  } catch {
    return undefined;
  }
}

const background: BackgroundParts = {
  serviceInstalled() {
    const service = inspectMacOSService({
      home: salidiumHome,
      userHome: homedir(),
      version: VERSION,
    });
    return service.installed || service.leftBehind;
  },
  daemon: () => presenceOf(readDaemonJson(salidiumHome)),
  async remove() {
    if (background.serviceInstalled())
      await serviceCommand('uninstall', { json: false, quiet: true });
    // An agent session that is open still has its hooks. The marker makes them save nothing.
    else if (existsSync(salidiumHome)) await setCollectionState('pause', 'stop');
    const left = daemonLeft(await stopDaemon(RUN_THIS_AGAIN), '');
    if (left) throw new Error(left);
  },
};

/**
 * Takes Salidium out of everything it was added to, in the order that leaves nothing failing: first
 * what agents call, then what runs. It never deletes what was recorded.
 */
export async function runUninstallCommand(
  extra: string | undefined,
  options: UninstallOptions,
  io: CompanionCliIo,
): Promise<number> {
  if (extra !== undefined) {
    io.err(
      'npx salidium uninstall removes Salidium from every agent. For one: npx salidium uninstall-hooks NAME, npx salidium mcp uninstall NAME\n',
    );
    return 2;
  }
  const home = options.salidiumHome ?? salidiumHome;
  const userHome = options.userHome ?? homedir();
  const env = options.env ?? process.env;
  const parts = options.background ?? background;
  const context = { userHome, salidiumHome: home, env };

  const stays: string[] = [];
  const hooks = providerIntegrations
    .map((agent) => ({ agent, state: agent.inspect(context) }))
    .filter(({ state }) => state.status !== 'not-configured')
    .filter(({ agent, state }) => {
      const there = state.status !== 'invalid' || namesSalidium(state.settingsPath);
      if (there === undefined)
        stays.push(`Hooks of ${agent.name}, if there are any: ${state.issue}`);
      return there;
    });
  const { entries } = installMcpClientConfigs({
    home: userHome,
    env,
    uninstall: true,
    dryRun: true,
  });
  const servers = entries.filter(({ target, configPath, status, reason }) => {
    if (status === 'kept')
      stays.push(
        `The server named salidium in ${target}, which Salidium did not add: ${configPath}`,
      );
    if (status !== 'refused') return status !== 'not-present' && status !== 'kept';
    const there = namesSalidium(configPath);
    if (there === undefined) stays.push(`MCP server in ${target}, if there is one: ${reason}`);
    return there;
  });
  const guardrailPreview = installAgentGuardrailHooks({
    baseDir: userHome,
    env,
    uninstall: true,
    dryRun: true,
  });
  const guardrails = guardrailPreview.entries.filter(({ target, configPath, status, reason }) => {
    if (status === 'would-remove') return true;
    if (status === 'refused') {
      const there = namesSalidium(configPath);
      if (there === undefined)
        stays.push(`Agent guardrail hooks in ${target}: ${guardrailRefusal(reason)}`);
      return there === true;
    }
    return false;
  });
  const service = parts.serviceInstalled();
  const daemon = await parts.daemon();

  const found = [
    ...hooks.map(({ agent, state }) => `Hooks of ${agent.name}: ${state.settingsPath}`),
    ...guardrails.map(
      ({ target, configPath }) => `Agent guardrail hooks of ${target}: ${configPath}`,
    ),
    ...servers.map(({ target, configPath }) => `MCP server in ${target}: ${configPath}`),
    ...(service ? ['Login service and menu bar'] : []),
    ...(daemon === 'reachable' ? ['Salidium running in the background'] : []),
    ...(daemon === 'unresponsive'
      ? ['Salidium in the background, if it still runs: it does not answer']
      : []),
  ];
  if (found.length === 0) {
    io.out('Salidium is not connected to any agent, and nothing of it is running.\n');
    io.out(whatStays(home, stays));
    return 0;
  }
  io.out(`This will be removed:\n${found.map((line) => `  ${line}\n`).join('')}`);
  io.out('Your reports and settings are kept.\n');
  if (!options.yes) {
    const answer = await io.ask?.('Remove Salidium from this computer?');
    if (!answer) {
      io.out(
        answer === undefined
          ? 'Nothing was removed. To agree without a question: npx salidium uninstall --yes\n'
          : 'Nothing was removed.\n',
      );
      return answer === undefined ? 1 : 0;
    }
  }

  const failed: string[] = [];
  const attempt = async (name: string, work: () => void | Promise<void>) => {
    try {
      await work();
    } catch (error) {
      failed.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  for (const { agent } of hooks)
    await attempt(`Hooks of ${agent.name}`, () => removeHooks(agent, context));
  for (const { target } of guardrails)
    await attempt(`Agent guardrail hooks of ${target}`, () =>
      removeGuardrails(target, userHome, env),
    );
  for (const { target } of servers)
    await attempt(`MCP server in ${target}`, () => removeServer(target, userHome, env));
  // Even when nothing runs: a session that is open keeps calling the hooks it started with.
  await attempt('Salidium in the background', () => parts.remove());

  if (failed.length > 0) {
    io.err(`Not removed:\n${failed.map((line) => `  ${line}\n`).join('')}`);
    io.err('The rest was removed. Run npx salidium uninstall again after fixing this.\n');
    return 1;
  }
  io.out('Removed.\n');
  io.out(whatStays(home, stays));
  return 0;
}

function removeHooks(
  agent: ProviderIntegration,
  context: { userHome: string; salidiumHome: string; env: NodeJS.ProcessEnv },
): void {
  agent.remove(context);
}

function removeGuardrails(
  target: AgentGuardrailTarget,
  baseDir: string,
  env: NodeJS.ProcessEnv,
): void {
  const [entry] = installAgentGuardrailHooks({
    baseDir,
    env,
    targets: [target],
    uninstall: true,
  }).entries;
  if (entry?.status === 'refused')
    throw new Error(
      `${guardrailRefusal(entry.reason)}. Delete the hook marked salidiumManaged by hand`,
    );
}

function removeServer(target: McpClientTarget, home: string, env: NodeJS.ProcessEnv): void {
  const [entry] = installMcpClientConfigs({
    home,
    env,
    targets: [target],
    uninstall: true,
  }).entries;
  if (entry?.status === 'refused') throw new Error(entry.reason);
}

function whatStays(home: string, found: readonly string[]): string {
  const waiting = existsSync(home) ? inspectQueue(home, { entryLimit: 0 }).totalFiles : 0;
  const lines = [
    ...(existsSync(home)
      ? [
          `Reports and settings: ${home}`,
          '  Restart agent sessions that are still open before you delete it.',
          ...(existsSync(join(home, 'engine'))
            ? [
                `Copies of source code, names and paths of repositories you opened: ${join(home, 'engine')}`,
                '  To delete these copies and all recorded sessions: npx salidium storage forget --all --yes',
                '  Or delete that folder, which also removes the trust zones and NDA locks you set.',
              ]
            : []),
        ]
      : []),
    ...(waiting === 0
      ? []
      : [
          `Prompts and other records that Salidium did not read yet: ${waiting ?? 'many'} files in ${join(home, 'spool')}`,
        ]),
    ...found,
    'Hooks and servers in other settings folders:',
    '  With --config-dir: npx salidium mcp uninstall --config-dir=PATH',
    '  With CLAUDE_CONFIG_DIR or CODEX_HOME: set it again and run npx salidium uninstall',
    'Copies of settings as they were before a change: *.salidium-backup, beside each file',
    'Hooks you added with npx salidium hook install: npx salidium hook uninstall (or npx salidium hook uninstall claude-code|codex)',
    'The command, if you installed it: npm uninstall -g salidium',
  ];
  return `\nWhat stays, and how to remove it:\n${lines.map((line) => `  ${line}\n`).join('')}`;
}
