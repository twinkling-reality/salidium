import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { readDaemonJson } from '@salidium/daemon';
import { type ProviderIntegration, providerIntegrations } from '../integrations.ts';
import { inspectMacOSService } from '../macosService.ts';
import type { CompanionCliIo } from './companion.ts';
import { installMcpClientConfigs, type McpClientTarget } from './mcpInstall.ts';
import { serviceCommand } from './service.ts';
import { presenceOf, salidiumHome, setCollectionState, stopDaemon, VERSION } from './shared.ts';

/** What runs in the background, which tests replace: nothing here may reach a real login service. */
export interface BackgroundParts {
  serviceInstalled(): boolean;
  daemonRunning(): Promise<boolean>;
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

const background: BackgroundParts = {
  serviceInstalled() {
    const service = inspectMacOSService({
      home: salidiumHome,
      userHome: homedir(),
      version: VERSION,
    });
    return service.installed || service.leftBehind;
  },
  daemonRunning: async () => (await presenceOf(readDaemonJson(salidiumHome))) !== 'absent',
  async remove() {
    if (background.serviceInstalled()) {
      if ((await serviceCommand('uninstall', { json: false, quiet: true })) !== 0)
        throw new Error('it was asked to stop and is still running');
      return;
    }
    // An agent session that is open still has its hooks. The marker makes them save nothing.
    if (existsSync(salidiumHome)) await setCollectionState('pause', 'stop');
    const stopped = await stopDaemon();
    if (stopped && !stopped.exited)
      throw new Error(`process ${stopped.pid} was asked to stop and is still running`);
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
      'salidium uninstall removes Salidium from every agent. For one: salidium uninstall-hooks NAME, salidium mcp uninstall NAME\n',
    );
    return 2;
  }
  const home = options.salidiumHome ?? salidiumHome;
  const userHome = options.userHome ?? homedir();
  const env = options.env ?? process.env;
  const parts = options.background ?? background;
  const context = { userHome, salidiumHome: home, env };

  const hooks = providerIntegrations
    .map((agent) => ({ agent, state: agent.inspect(context) }))
    .filter(({ state }) => state.status !== 'not-configured');
  const { entries } = installMcpClientConfigs({
    home: userHome,
    env,
    uninstall: true,
    dryRun: true,
  });
  const servers = entries.filter(({ status }) => status !== 'not-present' && status !== 'kept');
  const kept = entries
    .filter(({ status }) => status === 'kept')
    .map(
      ({ target, configPath }) =>
        `The server named salidium in ${target}, which Salidium did not add: ${configPath}`,
    );
  const service = parts.serviceInstalled();
  const running = await parts.daemonRunning();

  const found = [
    ...hooks.map(({ agent, state }) => `Hooks of ${agent.name}: ${state.settingsPath}`),
    ...servers.map(({ target, configPath }) => `MCP server in ${target}: ${configPath}`),
    ...(service ? ['Login service and menu bar'] : []),
    ...(running ? ['Salidium running in the background'] : []),
  ];
  if (found.length === 0) {
    io.out('Salidium is not connected to any agent, and nothing of it is running.\n');
    io.out(whatStays(home, kept));
    return 0;
  }
  io.out(`This will be removed:\n${found.map((line) => `  ${line}\n`).join('')}`);
  io.out('Your reports and settings are kept.\n');
  if (!options.yes) {
    const answer = await io.ask?.('Remove Salidium from this computer?');
    if (!answer) {
      io.out(
        answer === undefined
          ? 'Nothing was removed. To agree without a question: salidium uninstall --yes\n'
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
  for (const { target } of servers)
    await attempt(`MCP server in ${target}`, () => removeServer(target, userHome, env));
  // Even when nothing runs: a session that is open keeps calling the hooks it started with.
  await attempt('Salidium in the background', () => parts.remove());

  if (failed.length > 0) {
    io.err(`Not removed:\n${failed.map((line) => `  ${line}\n`).join('')}`);
    io.err('The rest was removed. Run salidium uninstall again after fixing this.\n');
    return 1;
  }
  io.out('Removed.\n');
  io.out(whatStays(home, kept));
  return 0;
}

function removeHooks(
  agent: ProviderIntegration,
  context: { userHome: string; salidiumHome: string; env: NodeJS.ProcessEnv },
): void {
  agent.remove(context);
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

function whatStays(home: string, kept: readonly string[]): string {
  const lines = [
    ...(existsSync(home)
      ? [
          `Reports and settings: ${home}`,
          '  Restart agent sessions that are still open before you delete it.',
        ]
      : []),
    ...kept,
    'Copies of settings as they were before a change: *.salidium-backup, beside each file',
    'Hooks you added with salidium hook install or --with-guardrails: salidium hook uninstall',
    'The command, if you installed it: npm uninstall -g salidium',
  ];
  return `\nWhat stays, and how to remove it:\n${lines.map((line) => `  ${line}\n`).join('')}`;
}
