import { homedir } from 'node:os';
import {
  connectBuiltInHooks,
  DEFAULT_PORT,
  daemonPaths,
  disableCompanionMode,
  loadCompanionConfig,
  readDaemonJson,
  TriadBridge,
  type TriadStatus,
  writeRelayScript,
} from '@salidium/daemon';
import {
  type CompanionCliIo,
  type CompanionDaemon,
  type CompanionPairing,
  type CompanionRefusal,
  pairCompanion,
  pairingLines,
  runningCompanionDaemon,
} from './companion.ts';
import { ensureDaemon, salidiumHome } from './shared.ts';

export const SETUP_HELP = `Usage:
  salidium setup [--companion] [--no-companion] [--stack] [--name=LABEL] [--url=BASE_URL] [--yes]
                 [--json]

Local-first setup for Salidium and sibling stack integrations:
  1. Configures provider hooks (Claude Code & Codex) idempotently
  2. Starts or verifies the local Salidium background daemon on 127.0.0.1
  3. Auto-discovers sibling stack services (Seorak :4317, Palate MCP, Noru Flow perception)
  4. When --companion or --stack is passed, pairs an iPad or other device and prints its QR code.
     That opens Salidium to your network, so it asks first, unless --yes is given
     (--no-companion closes it)
`;

export interface SetupCommandOptions {
  home?: string;
  userHome?: string;
  companion?: boolean;
  stack?: boolean;
  json?: boolean;
  skipDaemon?: boolean;
  yes?: boolean;
  label?: string;
  urlOverride?: string;
  triadBridge?: TriadBridge;
  ensureDaemon?: () => Promise<{ port: number; pid: number }>;
  companionDaemon?: CompanionDaemon;
}

export type SetupCommandIo = CompanionCliIo;

export async function runSetupCommand(
  argv: readonly string[],
  options: SetupCommandOptions = {},
  io: SetupCommandIo = {
    out: (t) => process.stdout.write(t),
    err: (t) => process.stderr.write(t),
  },
): Promise<number> {
  if (argv.includes('help') || argv.includes('--help') || argv.includes('-h')) {
    io.out(SETUP_HELP);
    return 0;
  }

  const home = options.home ?? salidiumHome;
  const userHome = options.userHome ?? homedir();
  const jsonOutput = options.json ?? argv.includes('--json');
  const explicitDisableCompanion = options.companion === false || argv.includes('--no-companion');
  const enableCompanion = explicitDisableCompanion
    ? false
    : Boolean(
        options.companion === true ||
          options.stack === true ||
          argv.includes('--companion') ||
          argv.includes('--stack'),
      );

  const paths = daemonPaths(home);
  writeRelayScript(paths.hooksDir, home);

  const hooksConfigured: string[] = [];
  const hooksRefused: { provider: string; reason: string }[] = [];
  for (const provider of ['claude-code', 'codex'] as const) {
    try {
      connectBuiltInHooks(provider, userHome, home);
      hooksConfigured.push(provider);
    } catch (error) {
      hooksRefused.push({
        provider,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const nameFlag = argv.find((a) => a.startsWith('--name='))?.slice('--name='.length);
  const urlFlag = argv.find((a) => a.startsWith('--url='))?.slice('--url='.length);
  const label = options.label ?? nameFlag;
  const url = options.urlOverride ?? urlFlag;

  let port = readDaemonJson(home)?.port ?? DEFAULT_PORT;
  let pid: number | null = readDaemonJson(home)?.pid ?? null;

  if (!options.skipDaemon && !argv.includes('--no-daemon')) {
    try {
      const startDaemonFn = options.ensureDaemon ?? ensureDaemon;
      const running = await startDaemonFn();
      port = running.port;
      pid = running.pid;
    } catch {
      // Continue setup even if daemon start was skipped in a restricted sandbox.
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
      label,
      url ? { pairingBaseUrl: url } : {},
      {
        json: jsonOutput,
        yes: options.yes ?? argv.includes('--yes'),
        ...(options.companionDaemon ? { daemon: options.companionDaemon } : {}),
      },
      io,
    );
    if (paired.ok) pairing = paired.value;
    else companionRefused = paired.refusal;
  }
  const exitCode = companionRefused ? 1 : 0;

  if (jsonOutput) {
    io.out(
      `${JSON.stringify(
        {
          daemon: { port, pid, home },
          hooksConfigured,
          hooksRefused,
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
    `Salidium stack setup complete (port ${port}${pid ? `, pid ${pid}` : ''}).`,
    `Hooks configured: ${hooksConfigured.length > 0 ? hooksConfigured.join(', ') : 'none'}`,
    ...hooksRefused.map(({ provider, reason }) => `  ${provider} was not configured: ${reason}`),
    '',
    'Stack Discovery:',
    `  Seorak (:4317) : ${
      triad.seorak.reachable
        ? `online (${triad.seorak.url})`
        : triad.seorak.detected
          ? `installed at ${triad.seorak.homeDir} (collector offline)`
          : 'not detected'
    }`,
    `  Palate (MCP)   : ${
      triad.palate.mcpConfigured
        ? `configured (${triad.palate.configuredIn.join(', ')})`
        : triad.palate.detected
          ? `detected at ${triad.palate.homeDir}`
          : 'not detected'
    }`,
    `  Noru Flow      : ${
      triad.noru.mcpConfigured || triad.noru.detected
        ? `detected (${[
            triad.noru.appPath ?? triad.noru.homeDir,
            triad.noru.mcpConfigured ? `MCP: ${triad.noru.configuredIn.join(', ')}` : null,
            triad.noru.visualCapturesCount > 0
              ? `${triad.noru.visualCapturesCount} captures`
              : null,
          ]
            .filter(Boolean)
            .join(' · ')})`
        : 'not detected'
    }`,
  ];

  if (pairing) {
    lines.push('', 'Companion Display:', '', ...pairingLines(pairing));
  } else if (companionRefused) {
    lines.push('', `Companion Display: not paired. ${companionRefused.message}`);
  } else {
    lines.push(
      '',
      'Companion Display: not paired. To read sessions on an iPad: salidium companion pair',
    );
  }

  io.out(`${lines.join('\n')}\n`);
  return exitCode;
}
