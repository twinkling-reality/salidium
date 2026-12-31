import { homedir } from 'node:os';
import {
  DEFAULT_PORT,
  disableCompanionMode,
  loadCompanionConfig,
  readDaemonJson,
  TriadBridge,
  type TriadStatus,
} from '@salidium/daemon';
import { type ProviderIntegration, providerIntegrations } from '../integrations.ts';
import {
  type CompanionCliIo,
  type CompanionDaemon,
  type CompanionPairing,
  type CompanionRefusal,
  pairCompanion,
  pairingLines,
  readOptions,
  report,
  runningCompanionDaemon,
} from './companion.ts';
import { ensureDaemon, salidiumHome } from './shared.ts';

export const SETUP_HELP = `Usage:
  salidium setup [--companion] [--no-companion] [--stack] [--name=LABEL] [--url=BASE_URL] [--yes]
                 [--json]

Sets Salidium up on this computer:
  1. Connects the coding agents it finds (Claude Code and Codex) by adding hooks to their settings.
     It asks first, unless --yes is given
  2. Starts Salidium in the background, reachable from this computer only
  3. Names the other tools it can work with, when one is on this computer
  4. With --companion or --stack, pairs an iPad or other device and prints its QR code.
     That opens Salidium to your network, so it asks first, unless --yes is given
     (--no-companion closes it). For another address or port, or a certificate, use instead:
     salidium companion pair
`;

const SWITCHES = ['--companion', '--no-companion', '--stack', '--no-daemon'];

export interface SetupCommandOptions {
  home?: string;
  userHome?: string;
  env?: NodeJS.ProcessEnv;
  companion?: boolean;
  stack?: boolean;
  json?: boolean;
  skipDaemon?: boolean;
  yes?: boolean;
  triadBridge?: TriadBridge;
  ensureDaemon?: () => Promise<{ port: number; pid: number }>;
  companionDaemon?: CompanionDaemon;
}

export type SetupCommandIo = CompanionCliIo;

interface HookSetup {
  configured: string[];
  notes: string[];
  refused: { provider: string; reason: string }[];
  /** Found, but nobody said yes. */
  skipped: { providers: string[]; reason: 'declined' | 'not-asked' } | null;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Adds hooks to the agents that are on this machine, once somebody agreed to it. */
async function connectAgents(
  context: { userHome: string; salidiumHome: string; env: NodeJS.ProcessEnv },
  { yes, json }: { yes: boolean; json: boolean },
  io: SetupCommandIo,
): Promise<HookSetup> {
  const result: HookSetup = { configured: [], notes: [], refused: [], skipped: null };
  const pending: ProviderIntegration[] = [];
  for (const agent of providerIntegrations) {
    if (!agent.detect(context).detected || !agent.liveHooksSupported(context)) continue;
    const inspection = agent.inspect(context);
    if (inspection.status === 'configured') result.configured.push(agent.id);
    else if (inspection.status === 'invalid')
      result.refused.push({
        provider: agent.id,
        reason: inspection.issue ?? `${inspection.settingsPath} is invalid`,
      });
    else pending.push(agent);
  }
  if (pending.length === 0) return result;

  if (!yes) {
    const names = pending.map((agent) => agent.name).join(' and ');
    if (io.ask && !json) {
      io.out('Salidium will add its hooks here. Other settings stay as they are.\n');
      for (const agent of pending) io.out(`  ${agent.inspect(context).settingsPath}\n`);
    }
    const answer = io.ask && !json ? await io.ask(`Connect ${names}?`) : undefined;
    if (!answer) {
      const providers = pending.map((agent) => agent.id);
      result.skipped = { providers, reason: answer === undefined ? 'not-asked' : 'declined' };
      return result;
    }
  }
  for (const agent of pending) {
    try {
      const installed = agent.install(context);
      result.configured.push(agent.id);
      if (installed.note) result.notes.push(installed.note);
      else {
        for (const validation of agent.validate(context)) {
          if (validation.level === 'info') result.notes.push(validation.message);
        }
      }
    } catch (error) {
      result.refused.push({ provider: agent.id, reason: message(error) });
    }
  }
  return result;
}

/** One line for each tool that is on this computer. A tool that is not there is not named. */
function otherTools({ seorak, palate, noru }: TriadStatus): string[] {
  const line = (name: string, ...facts: (string | false)[]) =>
    `  ${name}: ${facts.filter((fact) => fact !== false).join(', ')}`;
  const setUpIn = (tool: { mcpConfigured: boolean; configuredIn: string[] }) =>
    tool.mcpConfigured &&
    `set up in ${tool.configuredIn.filter((id) => id === 'claude-code' || id === 'codex').join(' and ')}`;
  const lines: string[] = [];
  if (seorak.reachable) lines.push(line('Seorak', `running at ${seorak.url}`));
  else if (seorak.detected)
    lines.push(line('Seorak', `installed in ${seorak.homeDir}`, 'not running'));
  if (palate.detected)
    lines.push(line('Palate', setUpIn(palate) || `installed in ${palate.homeDir}`));
  if (noru.detected) {
    const captures = noru.visualCapturesCount ?? 0;
    lines.push(
      line(
        'Noru',
        setUpIn(noru) || `installed in ${noru.appPath ?? noru.homeDir}`,
        captures > 0 && `${captures} ${captures === 1 ? 'capture' : 'captures'}`,
      ),
    );
  }
  return lines;
}

export async function runSetupCommand(
  argv: readonly string[],
  options: SetupCommandOptions = {},
  io: SetupCommandIo = {
    out: (t) => process.stdout.write(t),
    err: (t) => process.stderr.write(t),
  },
): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    io.out(SETUP_HELP);
    return 0;
  }

  const home = options.home ?? salidiumHome;
  const userHome = options.userHome ?? homedir();
  const jsonOutput = options.json ?? argv.includes('--json');
  const given = readOptions(argv, ['--name', '--url'], SWITCHES);
  if (!given.ok) return report(given.refusal, jsonOutput, io);
  const stray = given.value.words[1];
  if (stray === 'help') {
    io.out(SETUP_HELP);
    return 0;
  }
  if (stray !== undefined)
    return report({ error: 'invalid', message: `Unknown word: ${stray}` }, jsonOutput, io);
  const label = given.value.last('--name');
  const url = given.value.last('--url');
  const explicitDisableCompanion = options.companion === false || argv.includes('--no-companion');
  const enableCompanion = explicitDisableCompanion
    ? false
    : Boolean(
        options.companion === true ||
          options.stack === true ||
          argv.includes('--companion') ||
          argv.includes('--stack'),
      );

  const yes = options.yes ?? argv.includes('--yes');
  const hooks = await connectAgents(
    { userHome, salidiumHome: home, env: options.env ?? process.env },
    { yes, json: jsonOutput },
    io,
  );

  let port = readDaemonJson(home)?.port ?? DEFAULT_PORT;
  let pid: number | null = readDaemonJson(home)?.pid ?? null;
  let daemonError: string | null = null;
  let started = false;

  if (!options.skipDaemon && !argv.includes('--no-daemon')) {
    try {
      const startDaemonFn = options.ensureDaemon ?? ensureDaemon;
      const running = await startDaemonFn();
      port = running.port;
      pid = running.pid;
      started = true;
    } catch (error) {
      // The rest of the setup does not need it, and says what it found.
      daemonError = message(error);
    }
  }

  const bridge = options.triadBridge ?? new TriadBridge({ userHome });
  const triad: TriadStatus = await bridge.getStatus({ force: true });

  // After the daemon is up: pairing hands out a link only once something answers on it.
  let pairing: CompanionPairing | null = null;
  let companionRefused: CompanionRefusal | null = null;
  if (explicitDisableCompanion) {
    if (loadCompanionConfig(home).enabled) {
      disableCompanionMode(home);
      await (options.companionDaemon ?? runningCompanionDaemon(home)).apply();
    }
  } else if (enableCompanion) {
    const paired = await pairCompanion(
      home,
      label || undefined,
      url !== undefined ? { pairingBaseUrl: url } : {},
      {
        json: jsonOutput,
        yes,
        ...(options.companionDaemon ? { daemon: options.companionDaemon } : {}),
      },
      io,
    );
    if (paired.ok) pairing = paired.value;
    else companionRefused = paired.refusal;
  }
  const complete =
    !companionRefused &&
    !daemonError &&
    hooks.refused.length === 0 &&
    hooks.skipped?.reason !== 'not-asked';
  const exitCode = complete ? 0 : 1;

  if (jsonOutput) {
    io.out(
      `${JSON.stringify(
        {
          daemon: { port, pid, home, ...(daemonError ? { error: daemonError } : {}) },
          hooksConfigured: hooks.configured,
          hooksRefused: hooks.refused,
          hooksSkipped: hooks.skipped,
          triad,
          companion: pairing,
          companionRefused,
        },
        null,
        2,
      )}\n`,
    );
    return exitCode;
  }

  const lines: string[] = [
    complete
      ? `Salidium is set up${started ? ` and runs on port ${port} (pid ${pid})` : ''}.`
      : 'Salidium setup did not finish.',
    ...(daemonError ? [`Salidium is not running: ${daemonError}`] : []),
    `Connected agents: ${hooks.configured.length > 0 ? hooks.configured.join(', ') : 'none'}`,
    ...hooks.notes.map((note) => `  note: ${note}`),
    ...hooks.refused.map(({ provider, reason }) => `  ${provider} was not connected: ${reason}`),
    ...(hooks.skipped
      ? [
          `  ${hooks.skipped.providers.join(', ')} not connected. To connect: npx salidium setup --yes, or npx salidium install-hooks`,
        ]
      : []),
  ];

  const others = otherTools(triad);
  if (others.length > 0) lines.push('', 'Other tools found on this computer:', ...others);

  if (pairing) {
    lines.push('', ...pairingLines(pairing));
  } else if (companionRefused) {
    lines.push('', `No iPad or other device was paired. ${companionRefused.message}`);
  } else {
    lines.push(
      '',
      'To read your sessions on an iPad or another device: npx salidium companion pair',
    );
  }

  io.out(`${lines.join('\n')}\n`);
  return exitCode;
}
