import { homedir } from 'node:os';
import {
  type CompanionConfig,
  connectBuiltInHooks,
  DEFAULT_PORT,
  daemonPaths,
  disableCompanionMode,
  discoverCompanionAddresses,
  enableCompanionMode,
  type IssuedCompanionCredential,
  inspectBuiltInHooks,
  issueCompanionCredential,
  loadCompanionConfig,
  readDaemonJson,
  renderTerminalQr,
  TriadBridge,
  type TriadStatus,
  writeRelayScript,
} from '@salidium/daemon';
import { ensureDaemon, salidiumHome } from './shared.ts';

export const SETUP_HELP = `Usage:
  salidium setup [--companion] [--no-companion] [--stack] [--name=LABEL] [--url=BASE_URL] [--json]

Local-first setup for Salidium and sibling stack integrations:
  1. Configures provider hooks (Claude Code & Codex) idempotently
  2. Starts or verifies the local Salidium background daemon on 127.0.0.1 by default
  3. Auto-discovers sibling stack services (Seorak :4317, Palate MCP, Noru Flow perception)
  4. When --companion or --stack is passed, enables Companion Display mode (0.0.0.0) before
     starting the daemon and prints the iPad Pro pairing QR code (--no-companion disables it)
`;

export interface SetupCommandOptions {
  home?: string;
  userHome?: string;
  companion?: boolean;
  stack?: boolean;
  json?: boolean;
  skipDaemon?: boolean;
  label?: string;
  urlOverride?: string;
  triadBridge?: TriadBridge;
  ensureDaemon?: () => Promise<{ port: number; pid: number }>;
}

export interface SetupCommandIo {
  out: (text: string) => void;
  err: (text: string) => void;
}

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
  for (const provider of ['claude-code', 'codex'] as const) {
    try {
      inspectBuiltInHooks(provider, userHome, home);
      connectBuiltInHooks(provider, userHome, home);
      hooksConfigured.push(provider);
    } catch {
      // Ignore provider hook configuration failure if provider home is absent.
    }
  }

  const nameFlag = argv.find((a) => a.startsWith('--name='))?.slice('--name='.length);
  const urlFlag = argv.find((a) => a.startsWith('--url='))?.slice('--url='.length);
  const label = options.label ?? nameFlag ?? 'iPad Pro Companion';
  const urlOverride = options.urlOverride ?? urlFlag;

  let preparedCompanion:
    | {
        config: CompanionConfig;
        issued: IssuedCompanionCredential;
      }
    | undefined;

  if (explicitDisableCompanion && loadCompanionConfig(home).enabled) {
    disableCompanionMode(home);
  } else if (enableCompanion) {
    const config = enableCompanionMode(home, {
      ...(urlOverride ? { pairingBaseUrl: urlOverride } : {}),
    });
    const issued = issueCompanionCredential(home, label);
    preparedCompanion = { config, issued };
  }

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

  let pairing: {
    id: string;
    name: string;
    token: string;
    url: string;
    candidateUrls: string[];
  } | null = null;

  if (preparedCompanion) {
    const { config: companionConfig, issued } = preparedCompanion;
    const addresses = discoverCompanionAddresses(port, companionConfig);
    const baseUrl = (urlOverride || addresses.primaryUrl).replace(/\/+$/, '');
    const pairingUrl = `${baseUrl}/#companion=${issued.token}`;
    pairing = {
      id: issued.id,
      name: issued.name,
      token: issued.token,
      url: pairingUrl,
      candidateUrls: addresses.urls.map(
        (u) => `${u.replace(/\/+$/, '')}/#companion=${issued.token}`,
      ),
    };
  }

  if (jsonOutput) {
    io.out(
      `${JSON.stringify(
        {
          daemon: { port, pid, home },
          hooksConfigured,
          triad,
          companion: pairing,
        },
        null,
        2,
      )}\n`,
    );
    return 0;
  }

  const lines: string[] = [
    `Salidium stack setup complete (port ${port}${pid ? `, pid ${pid}` : ''}).`,
    `Hooks configured: ${hooksConfigured.length > 0 ? hooksConfigured.join(', ') : 'none detected'}`,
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
    lines.push(
      '',
      `iPad Pro Companion Display (${pairing.name}, credential ${pairing.id}):`,
      '',
      renderTerminalQr(pairing.url),
      '',
      `  Pairing URL: ${pairing.url}`,
      '  Scan with the iPad Camera app and tap "Add to Home Screen" for full-screen companion mode.',
      '',
    );
  } else {
    lines.push(
      '',
      `Companion Display: disabled (bound to 127.0.0.1:${port}; pass --companion or --stack to pair an iPad Pro).`,
    );
  }

  io.out(`${lines.join('\n')}\n`);
  return 0;
}
