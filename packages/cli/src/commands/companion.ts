import {
  type CompanionConfig,
  companionConfigPath,
  companionCredentialsPath,
  DEFAULT_PORT,
  disableCompanionMode,
  discoverCompanionAddresses,
  enableCompanionMode,
  issueCompanionCredential,
  listCompanionCredentials,
  loadCompanionConfig,
  readDaemonJson,
  renderTerminalQr,
  revokeCompanionCredential,
} from '@salidium/daemon';

export const COMPANION_HELP = `Usage:
  salidium companion pair [NAME]    Mint a persistent read-only companion token and print a QR code
  salidium companion enable         Enable the opt-in companion listener for iPad / LAN / Tailscale
  salidium companion disable        Disable companion network access
  salidium companion status         Show companion mode configuration and reachable URLs
  salidium companion list           List companion credentials (never their secrets)
  salidium companion revoke ID      Revoke one companion credential immediately

Options for enable / pair:
  --host=IP                         Bind address when companion mode is enabled (default 0.0.0.0)
  --allow-host=HOST                 Add an explicit allowed Host / Origin entry (repeatable)
  --url=BASE_URL                    Explicit base URL for the pairing link and QR code
  --name=LABEL                      Label for the issued companion credential (default "iPad Pro")
  --tls-cert=PATH                   TLS certificate path for HTTPS companion connections
  --tls-key=PATH                    TLS private key path for HTTPS companion connections
  --json                            Print machine-readable JSON output
`;

export interface CompanionCliIo {
  out: (text: string) => void;
  err: (text: string) => void;
}

function parseFlagValue(argv: readonly string[], prefix: string): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? '';
    if (arg.startsWith(`${prefix}=`)) {
      return arg.slice(prefix.length + 1).trim();
    }
    if (arg === prefix && i + 1 < argv.length) {
      return (argv[i + 1] ?? '').trim();
    }
  }
  return undefined;
}

function parseRepeatedFlagValues(argv: readonly string[], prefix: string): string[] {
  const values: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? '';
    if (arg.startsWith(`${prefix}=`)) {
      const val = arg.slice(prefix.length + 1).trim();
      if (val) values.push(val);
    } else if (arg === prefix && i + 1 < argv.length) {
      const val = (argv[i + 1] ?? '').trim();
      if (val) values.push(val);
    }
  }
  return values;
}

export function runCompanionCommand(
  home: string,
  subcommand: string | undefined,
  args: readonly string[],
  argv: readonly string[],
  options: { json: boolean },
  io: CompanionCliIo = {
    out: (t) => process.stdout.write(t),
    err: (t) => process.stderr.write(t),
  },
): number {
  const sub = subcommand ?? 'status';
  const runningPort = readDaemonJson(home)?.port ?? DEFAULT_PORT;

  if (sub === 'help' || sub === '--help' || sub === '-h') {
    io.out(COMPANION_HELP);
    return 0;
  }

  if (sub === 'enable') {
    const bindHost = parseFlagValue(argv, '--host');
    const allowedHosts = parseRepeatedFlagValues(argv, '--allow-host');
    const pairingBaseUrl = parseFlagValue(argv, '--url');
    const certPath = parseFlagValue(argv, '--tls-cert');
    const keyPath = parseFlagValue(argv, '--tls-key');

    const config = enableCompanionMode(home, {
      ...(bindHost ? { bindHost } : {}),
      ...(allowedHosts.length > 0 ? { allowedHosts } : {}),
      ...(pairingBaseUrl ? { pairingBaseUrl } : {}),
      ...(certPath && keyPath ? { tls: { certPath, keyPath } } : {}),
    });
    const addresses = discoverCompanionAddresses(runningPort, config);

    if (options.json) {
      io.out(
        `${JSON.stringify(
          {
            config,
            configPath: companionConfigPath(home),
            port: runningPort,
            addresses,
          },
          null,
          2,
        )}\n`,
      );
      return 0;
    }

    io.out(
      [
        `Companion mode enabled (bind ${config.bindHost}:${runningPort}).`,
        `Reachable URLs: ${addresses.urls.join(', ')}`,
        'Restart the daemon (`salidium restart --no-open`) if it was previously bound only to 127.0.0.1.',
        'Pair an iPad Pro display with: salidium companion pair',
        '',
      ].join('\n'),
    );
    return 0;
  }

  if (sub === 'disable') {
    const config = disableCompanionMode(home);
    if (options.json) {
      io.out(`${JSON.stringify({ config, configPath: companionConfigPath(home) }, null, 2)}\n`);
      return 0;
    }
    io.out(
      'Companion mode disabled. Restart the daemon (`salidium restart --no-open`) to bind strictly to 127.0.0.1.\n',
    );
    return 0;
  }

  if (sub === 'pair') {
    const explicitName =
      parseFlagValue(argv, '--name') ??
      args
        .filter((a) => !a.startsWith('--'))
        .join(' ')
        .trim();
    const label = explicitName || 'iPad Pro Companion';
    const urlOverride = parseFlagValue(argv, '--url');
    const bindHost = parseFlagValue(argv, '--host');
    const allowedHosts = parseRepeatedFlagValues(argv, '--allow-host');

    let config: CompanionConfig = loadCompanionConfig(home);
    if (!config.enabled || urlOverride || bindHost || allowedHosts.length > 0) {
      config = enableCompanionMode(home, {
        ...(bindHost ? { bindHost } : {}),
        ...(allowedHosts.length > 0 ? { allowedHosts } : {}),
        ...(urlOverride ? { pairingBaseUrl: urlOverride } : {}),
      });
    }

    let issued: ReturnType<typeof issueCompanionCredential>;
    try {
      issued = issueCompanionCredential(home, label);
    } catch (error) {
      io.err(`${error instanceof Error ? error.message : String(error)}\n`);
      return 1;
    }

    const addresses = discoverCompanionAddresses(runningPort, config);
    const baseUrl = (urlOverride || addresses.primaryUrl).replace(/\/+$/, '');
    const pairingUrl = `${baseUrl}/#companion=${issued.token}`;

    if (options.json) {
      io.out(
        `${JSON.stringify(
          {
            id: issued.id,
            name: issued.name,
            createdAt: issued.createdAt,
            token: issued.token,
            url: pairingUrl,
            baseUrl,
            candidateUrls: addresses.urls.map(
              (u) => `${u.replace(/\/+$/, '')}/#companion=${issued.token}`,
            ),
          },
          null,
          2,
        )}\n`,
      );
      return 0;
    }

    const qrAscii = renderTerminalQr(pairingUrl);
    io.out(
      [
        `Paired read-only companion credential ${issued.id} ("${issued.name}").`,
        'This credential is stored as a SHA-256 digest and does not rotate when the Mac daemon restarts.',
        '',
        qrAscii,
        '',
        'Scan the QR code above with the iPad Pro Camera app, or open:',
        `  ${pairingUrl}`,
        '',
        `Revoke anytime with: salidium companion revoke ${issued.id}`,
        '',
      ].join('\n'),
    );
    return 0;
  }

  if (sub === 'list') {
    const credentials = listCompanionCredentials(home);
    if (options.json) {
      io.out(`${JSON.stringify({ credentials }, null, 2)}\n`);
      return 0;
    }
    if (credentials.length === 0) {
      io.out('No companion credentials. Pair a device with: salidium companion pair\n');
      return 0;
    }
    const idWidth = 12;
    io.out(
      `${'ID'.padEnd(idWidth)}  ${'STATUS'.padEnd(10)}  ${'CREATED'.padEnd(24)}  NAME\n${credentials
        .map((c) => {
          const status = c.revokedAt ? 'revoked' : 'active';
          return `${c.id.padEnd(idWidth)}  ${status.padEnd(10)}  ${c.createdAt.padEnd(24)}  ${c.name}`;
        })
        .join('\n')}\n`,
    );
    return 0;
  }

  if (sub === 'revoke') {
    const id = args[0];
    if (!id) {
      io.err('Specify a credential ID to revoke: salidium companion revoke ID\n');
      return 2;
    }
    const revoked = revokeCompanionCredential(home, id);
    if (!revoked) {
      io.err(`No active companion credential found with id ${id}\n`);
      return 1;
    }
    if (options.json) {
      io.out(`${JSON.stringify({ id, revoked: true }, null, 2)}\n`);
      return 0;
    }
    io.out(`Revoked companion credential ${id}.\n`);
    return 0;
  }

  if (sub === 'status') {
    const config = loadCompanionConfig(home);
    const credentials = listCompanionCredentials(home);
    const activeCount = credentials.filter((c) => !c.revokedAt).length;
    const addresses = discoverCompanionAddresses(runningPort, config);

    if (options.json) {
      io.out(
        `${JSON.stringify(
          {
            enabled: config.enabled,
            bindHost: config.bindHost,
            port: runningPort,
            activeCredentials: activeCount,
            totalCredentials: credentials.length,
            addresses,
            configPath: companionConfigPath(home),
            credentialsPath: companionCredentialsPath(home),
          },
          null,
          2,
        )}\n`,
      );
      return 0;
    }

    io.out(
      [
        `Companion mode: ${config.enabled ? 'enabled' : 'disabled'} (bind ${config.bindHost}:${runningPort})`,
        `Active companion credentials: ${activeCount}`,
        `Reachable URLs: ${addresses.urls.join(', ')}`,
        '',
      ].join('\n'),
    );
    return 0;
  }

  io.err(`Unknown companion subcommand: ${sub}\n\n${COMPANION_HELP}`);
  return 2;
}
