import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { createSecureContext } from 'node:tls';
import { isDeepStrictEqual } from 'node:util';
import { localTime } from '@salidium/core';
import {
  type CompanionConfig,
  type CompanionStatus,
  type CompanionTlsConfig,
  companionBindHost,
  companionConfigPath,
  companionCredentialsPath,
  companionScheme,
  DEFAULT_COMPANION_BIND_HOST,
  DEFAULT_PORT,
  disableCompanionMode,
  discoverCompanionAddresses,
  enableCompanionMode,
  isLoopbackAddress,
  issueCompanionCredential,
  listCompanionCredentials,
  loadCompanionConfig,
  localNetworkAddresses,
  readDaemonJson,
  renderTerminalQr,
  revokeCompanionCredential,
  saveCompanionConfig,
} from '@salidium/daemon';

export const COMPANION_HELP = `Usage:
  salidium companion pair [NAME]    Pair a device: open Salidium to it and print its link and QR code
  salidium companion enable         Open Salidium to paired devices without pairing a new one
  salidium companion disable        Close it again and disconnect every paired device
  salidium companion status         Show whether it is open, where, and for how many devices
  salidium companion list           List paired devices (never their secrets)
  salidium companion revoke ID      Unpair one device and disconnect it

A paired device can read every session and change nothing. Nothing is open to the network until
you pair a device or enable this, and Salidium asks before it opens anything. The connection is
not encrypted unless you give a certificate.

Options for enable / pair:
  --host=IP                         Address to listen on (default: this computer's network address)
  --port=N                          Port to listen on (default: the port after Salidium's own)
  --allow-host=HOST                 Another name devices may use for this computer (repeatable)
  --url=BASE_URL                    Address to put in the link, if devices reach this computer by another
                                    one. With https and no certificate, something else must forward
                                    to Salidium, so it listens on 127.0.0.1 only
  --name=LABEL                      Label for the paired device (default "Paired device")
  --tls-cert=PATH --tls-key=PATH    Certificate and private key, to encrypt the connection
  --yes                             Do not ask before opening Salidium to the network
  --json                            Print machine-readable JSON output. With pair it prints the device's
                                    key, so it needs --yes
`;

const DEFAULT_LABEL = 'Paired device';
const NOT_RUNNING =
  'Salidium is not running, or was started by an older version. Start it first: npx salidium restart --no-open';

export interface CompanionCliIo {
  out: (text: string) => void;
  err: (text: string) => void;
  /** Asks a yes or no question. Absent when nobody is there to answer. */
  ask?: (question: string) => Promise<boolean>;
}

/** The running daemon's side of companion mode. `undefined` is no answer: nothing is running. */
export interface CompanionDaemon {
  status: () => Promise<CompanionStatus | undefined>;
  /** Takes up the stored configuration at once. */
  apply: () => Promise<CompanionStatus | undefined>;
}

export interface CompanionCommandOptions {
  json: boolean;
  yes?: boolean;
  daemon?: CompanionDaemon;
}

export interface CompanionRequest {
  bindHost?: string;
  port?: number;
  allowedHosts?: string[];
  /** Empty forgets the stored one. */
  pairingBaseUrl?: string;
  tls?: CompanionTlsConfig;
}

export interface CompanionPairing {
  id: string;
  name: string;
  createdAt: string;
  token: string;
  url: string;
  baseUrl: string;
  candidateUrls: string[];
  encrypted: boolean;
  listener: { host: string; port: number };
}

export interface CompanionRefusal {
  error:
    | 'invalid'
    | 'not-running'
    | 'no-address'
    | 'no-terminal'
    /** A yes would open Salidium to a network. */
    | 'confirmation-required'
    /** A yes would print a key and open nothing more. */
    | 'key-confirmation-required'
    | 'declined'
    | 'failed';
  message: string;
  host?: string;
  port?: number;
  encrypted?: boolean;
}

type Outcome<T> = { ok: true; value: T } | { ok: false; refusal: CompanionRefusal };

function refuse(
  error: CompanionRefusal['error'],
  message: string,
  detail: Omit<CompanionRefusal, 'error' | 'message'> = {},
): { ok: false; refusal: CompanionRefusal } {
  return { ok: false, refusal: { error, message, ...detail } };
}

export function runningCompanionDaemon(home: string): CompanionDaemon {
  const call = async (method: 'GET' | 'POST'): Promise<CompanionStatus | undefined> => {
    const record = readDaemonJson(home);
    if (!record) return undefined;
    try {
      const response = await fetch(`http://127.0.0.1:${record.port}/api/companion`, {
        method,
        headers: { Authorization: `Bearer ${record.token}` },
        signal: AbortSignal.timeout(5_000),
      });
      return response.ok ? ((await response.json()) as CompanionStatus) : undefined;
    } catch {
      return undefined;
    }
  };
  return { status: () => call('GET'), apply: () => call('POST') };
}

const VALUE_FLAGS = [
  '--host',
  '--port',
  '--allow-host',
  '--url',
  '--name',
  '--tls-cert',
  '--tls-key',
];
const SWITCHES = ['--json', '--yes', '-y', '--no-open', '--quiet', '--no-resume'];

/** An option the command does not know is an error: a mistyped --tls-cert must not mean no TLS. */
export function readOptions(
  argv: readonly string[],
  valueFlags: readonly string[],
  switches: readonly string[] = [],
): Outcome<{
  last: (flag: string) => string | undefined;
  all: Map<string, string[]>;
  words: string[];
}> {
  const values = new Map<string, string[]>();
  const words: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? '';
    if (!arg.startsWith('-')) {
      words.push(arg);
      continue;
    }
    if (SWITCHES.includes(arg) || switches.includes(arg)) continue;
    const equals = arg.indexOf('=');
    const flag = equals === -1 ? arg : arg.slice(0, equals);
    if (!valueFlags.includes(flag)) return refuse('invalid', `Unknown option: ${flag}`);
    const value = equals === -1 ? argv[++i] : arg.slice(equals + 1);
    if (value === undefined) return refuse('invalid', `${flag} needs a value`);
    values.set(flag, [...(values.get(flag) ?? []), value.trim()]);
  }
  return { ok: true, value: { last: (flag) => values.get(flag)?.at(-1), all: values, words } };
}

function parseOptions(
  argv: readonly string[],
): Outcome<{ request: CompanionRequest; name: string | undefined }> {
  const read = readOptions(argv, VALUE_FLAGS);
  if (!read.ok) return read;
  const { last, all, words } = read.value;

  const host = last('--host')?.replace(/^\[(.*)\]$/, '$1');
  const bindHost = host === 'localhost' ? DEFAULT_COMPANION_BIND_HOST : host && plainAddress(host);
  if (host !== undefined && !bindHost)
    return refuse('invalid', '--host must be an IP address of this computer');
  const portText = last('--port');
  const port = portText === undefined ? undefined : Number(portText);
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65_535))
    return refuse('invalid', '--port must be a number from 1 to 65535');
  const certPath = last('--tls-cert');
  const keyPath = last('--tls-key');
  const tls = certPath && keyPath ? { certPath, keyPath } : undefined;
  // An empty path is a variable that was not set, and must not mean no encryption.
  if (!tls && (certPath !== undefined || keyPath !== undefined))
    return refuse('invalid', 'Give a path for both --tls-cert and --tls-key, or leave both out');
  const problem = tls && certificateProblem(tls);
  if (problem) return refuse('invalid', problem);
  const url = last('--url');
  const allowedHosts = (all.get('--allow-host') ?? []).filter(Boolean);
  return {
    ok: true,
    value: {
      // The words before the options' values are `companion` and the subcommand.
      name: last('--name') || words.slice(2).join(' ').trim() || undefined,
      request: {
        ...(bindHost ? { bindHost } : {}),
        ...(port !== undefined ? { port } : {}),
        ...(allowedHosts.length > 0 ? { allowedHosts } : {}),
        ...(url !== undefined ? { pairingBaseUrl: url } : {}),
        ...(tls ? { tls } : {}),
      },
    },
  };
}

/** An address in its one short form, so that ::0 is known for what it is, or nothing. */
function plainAddress(host: string): string | undefined {
  if (isIP(host) !== 6) return isIP(host) === 4 ? host : undefined;
  if (host.includes('%')) return undefined;
  const short = new URL(`http://[${host}]`).hostname.slice(1, -1);
  // An IPv4 address in IPv6 form would be shown as numbers nobody recognizes.
  return short.startsWith('::ffff:') ? undefined : short;
}

function originOf(url: string): string | null {
  try {
    const parsed = new URL(url);
    const plain =
      ['http:', 'https:'].includes(parsed.protocol) &&
      parsed.pathname === '/' &&
      !parsed.search &&
      !parsed.hash &&
      !parsed.username &&
      !parsed.password;
    return plain ? parsed.origin : null;
  } catch {
    return null;
  }
}

function certificateProblem(tls: CompanionTlsConfig): string | undefined {
  try {
    createSecureContext({ cert: readFileSync(tls.certPath), key: readFileSync(tls.keyPath) });
    return undefined;
  } catch (error) {
    return `The certificate and key cannot be used: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/** What anyone about to open Salidium to a network has to know, in the words they would use. */
function openingNotice(host: string, port: number, encrypted: boolean): string {
  const where =
    host === '0.0.0.0' || host === '::'
      ? `every network this computer joins, port ${port}`
      : `${host}, port ${port}`;
  return [
    'This opens Salidium to other devices on your network.',
    `  Address: ${where}`,
    encrypted
      ? '  Encrypted with the certificate you gave.'
      : '  Not encrypted: anyone who can watch this network can read what is shown on the paired device,\n  your prompts and replies included, and can copy its key and use it.',
    '  A paired device can read every session, raw records included. It can change nothing.',
    '  It stays open until you run: npx salidium companion disable',
    '',
  ].join('\n');
}

function listenFailure(status: Extract<CompanionStatus, { state: 'failed' }>): string {
  const at = `${status.host}, port ${status.port}`;
  if (status.reason.includes('EADDRINUSE'))
    return `Something else already uses ${at}. Choose another port with --port=N.`;
  if (status.reason.includes('EADDRNOTAVAIL'))
    return `This computer does not have the address ${status.host} now. Give one it has with --host=IP.`;
  return `Salidium could not listen on ${at}: ${status.reason}`;
}

function linkProblem(config: CompanionConfig, host: string, port: number): string | undefined {
  // On a loopback address something else answers devices, and only its owner knows where.
  if (!config.pairingBaseUrl || isLoopbackAddress(host)) return undefined;
  const url = new URL(config.pairingBaseUrl);
  if (config.tls && url.protocol === 'http:')
    return `The link address ${config.pairingBaseUrl} must start with https, because a certificate is set.`;
  const linkHost = url.hostname.replace(/^\[(.*)\]$/, '$1');
  const own = linkHost === host || localNetworkAddresses().includes(linkHost);
  const linkPort = Number(url.port) || (url.protocol === 'https:' ? 443 : 80);
  if (own && linkPort !== port)
    return `The link address ${config.pairingBaseUrl} is this computer on port ${linkPort}, and paired devices connect on port ${port}.`;
  return undefined;
}

function endpoint(at: Extract<CompanionStatus, { state: 'listening' }>): string {
  const reach = isLoopbackAddress(at.host)
    ? 'this computer only'
    : at.scheme === 'https'
      ? 'encrypted'
      : 'not encrypted';
  return `${at.host}, port ${at.port} (${reach})`;
}

interface Opened {
  config: CompanionConfig;
  status: Extract<CompanionStatus, { state: 'listening' }> | undefined;
  /** Puts back what was stored before. */
  undo: () => Promise<void>;
}

/**
 * Enables companion mode with what was asked for, over what was stored, and only after a yes when
 * that opens Salidium to a network it is not open to already. Nothing is stored before the yes, and
 * a listener that cannot open leaves the stored configuration as it was.
 */
async function openCompanion(
  home: string,
  request: CompanionRequest,
  forPairing: boolean,
  options: CompanionCommandOptions,
  io: CompanionCliIo,
): Promise<Outcome<Opened>> {
  const daemon = options.daemon ?? runningCompanionDaemon(home);
  const running = (await daemon.status()) !== undefined;
  if (forPairing && !running) return refuse('not-running', NOT_RUNNING);

  const before = loadCompanionConfig(home);
  const givenLink = request.pairingBaseUrl ?? before.pairingBaseUrl;
  const link = givenLink ? originOf(givenLink) : undefined;
  if (link === null)
    return refuse('invalid', 'The link address must be an http or https address with no path.');
  const tls = request.tls ?? before.tls;
  const forwarded = Boolean(link?.startsWith('https:') && !tls);
  const bindHost =
    request.bindHost ??
    // What forwards https now is the way in, so the plain one that was open before is closed.
    (forwarded && request.pairingBaseUrl !== undefined ? undefined : before.bindHost) ??
    (forwarded ? DEFAULT_COMPANION_BIND_HOST : localNetworkAddresses()[0]);
  if (!bindHost)
    return refuse(
      'no-address',
      'This computer is not connected to a network. Connect it, or give an address with --host=IP.',
    );
  if (forPairing && isLoopbackAddress(bindHost) && !link)
    return refuse(
      'no-address',
      `Paired devices are set to connect on ${bindHost}, which only this computer can reach. Give an address they can reach with --host=IP, or, if something forwards to it, the address they open with --url=URL.`,
    );
  const mainPort = readDaemonJson(home)?.port ?? DEFAULT_PORT;
  const port = request.port ?? before.port ?? mainPort + 1;
  if (port === mainPort)
    return refuse('invalid', `Port ${port} is Salidium's own. Choose another with --port=N.`);

  const encrypted = Boolean(tls);
  const alreadyOpen = before.enabled && companionBindHost(before) === bindHost;
  if (!isLoopbackAddress(bindHost) && !alreadyOpen && !options.yes) {
    const notice = openingNotice(bindHost, port, encrypted);
    if (options.json || !io.ask)
      return refuse(
        'confirmation-required',
        `${notice}Nothing was opened. The person who uses this computer has to agree, in a terminal or with --yes.`,
        { host: bindHost, port, encrypted },
      );
    io.out(notice);
    if (!(await io.ask('Open it?'))) return refuse('declined', 'Nothing was opened.');
  }
  if (forPairing && options.json && !options.yes)
    return refuse(
      'key-confirmation-required',
      'This prints a key that lasts and can read every session. The person who uses this computer has to agree with --yes. No device was paired.',
    );

  // Read again: someone may have disabled it while the question waited.
  const stored = loadCompanionConfig(home);
  const config = enableCompanionMode(home, {
    ...request,
    bindHost,
    ...(request.pairingBaseUrl !== undefined ? { pairingBaseUrl: link ?? '' } : {}),
  });
  const undo = async () => {
    // What someone else changed since is newer than what this would put back.
    if (isDeepStrictEqual(loadCompanionConfig(home), config)) saveCompanionConfig(home, stored);
    await daemon.apply();
  };
  if (!running) return { ok: true, value: { config, status: undefined, undo } };
  const status = await daemon.apply();
  if (status?.state !== 'listening') {
    await undo();
    return status?.state === 'failed'
      ? refuse('failed', listenFailure(status), { host: bindHost, port })
      : refuse('not-running', NOT_RUNNING);
  }
  const problem = linkProblem(config, status.host, status.port);
  if (problem) {
    await undo();
    return refuse('invalid', `${problem} Give another with --url=URL, or --url= for none.`);
  }
  return { ok: true, value: { config, status, undo } };
}

/** Pairs one device: a listener that is open now, a credential, and a link that opens it. */
export async function pairCompanion(
  home: string,
  label: string | undefined,
  request: CompanionRequest,
  options: CompanionCommandOptions,
  io: CompanionCliIo,
): Promise<Outcome<CompanionPairing>> {
  // The link and its QR code are a key that lasts. An agent that runs this would keep them in its
  // record, which every paired device can read, so a revoked one could come back with it. With --json
  // there is no QR code, and the redaction of records knows the key in the link.
  if (!options.json && !io.ask)
    return refuse(
      'no-terminal',
      'Pairing shows a key that only you should see, so a person has to run it in a terminal: npx salidium companion pair. No device was paired.',
    );
  const opened = await openCompanion(home, request, true, options, io);
  if (!opened.ok) return opened;
  const { config, status, undo } = opened.value;
  const addresses = discoverCompanionAddresses(status?.port ?? 0, config);
  const baseUrl = addresses.primaryUrl;
  if (!status || !baseUrl) {
    await undo();
    return refuse('failed', 'Salidium has no address another device could open.');
  }
  let issued: ReturnType<typeof issueCompanionCredential>;
  try {
    issued = issueCompanionCredential(home, label ?? DEFAULT_LABEL);
  } catch (error) {
    await undo();
    return refuse('failed', error instanceof Error ? error.message : String(error));
  }
  return {
    ok: true,
    value: {
      id: issued.id,
      name: issued.name,
      createdAt: issued.createdAt,
      token: issued.token,
      url: `${baseUrl}/#companion=${issued.token}`,
      baseUrl,
      candidateUrls: addresses.urls.map((url) => `${url}/#companion=${issued.token}`),
      encrypted: baseUrl.startsWith('https:'),
      listener: { host: status.host, port: status.port },
    },
  };
}

/** The pairing as a person reads it, with what it opened said again where the link is. */
export function pairingLines(pairing: CompanionPairing): string[] {
  const { host, port } = pairing.listener;
  return [
    `Paired "${pairing.name}" (${pairing.id}). It can read every session and change nothing.`,
    '',
    renderTerminalQr(pairing.url),
    '',
    "Scan the QR code above with the device's camera, or open:",
    `  ${pairing.url}`,
    '',
    pairing.encrypted
      ? 'This link is encrypted.'
      : 'This link is not encrypted: anyone who can watch the network can read what it shows, and copy its key.',
    ...(isLoopbackAddress(host)
      ? [`Something on this computer must forward that address to ${host}, port ${port}.`]
      : [
          `Salidium is open on ${host === '0.0.0.0' || host === '::' ? 'every network this computer joins' : host}, port ${port}, until you run: npx salidium companion disable`,
        ]),
    `Unpair this device with: npx salidium companion revoke ${pairing.id}`,
    '',
  ];
}

export function report(refusal: CompanionRefusal, json: boolean, io: CompanionCliIo): number {
  if (json) io.out(`${JSON.stringify(refusal, null, 2)}\n`);
  else io.err(`${refusal.message}\n`);
  return ['invalid', 'no-terminal', 'confirmation-required', 'key-confirmation-required'].includes(
    refusal.error,
  )
    ? 2
    : 1;
}

export async function runCompanionCommand(
  home: string,
  subcommand: string | undefined,
  args: readonly string[],
  argv: readonly string[],
  options: CompanionCommandOptions,
  io: CompanionCliIo = {
    out: (t) => process.stdout.write(t),
    err: (t) => process.stderr.write(t),
  },
): Promise<number> {
  const sub = subcommand ?? 'status';
  const daemon = options.daemon ?? runningCompanionDaemon(home);

  if (sub === 'help' || argv.includes('--help') || argv.includes('-h')) {
    io.out(COMPANION_HELP);
    return 0;
  }
  if (argv.includes('--dry-run')) {
    io.err('--dry-run is not supported by companion\n');
    return 2;
  }

  if (sub === 'enable') {
    const parsed = parseOptions(argv);
    if (!parsed.ok) return report(parsed.refusal, options.json, io);
    const opened = await openCompanion(home, parsed.value.request, false, options, io);
    if (!opened.ok) return report(opened.refusal, options.json, io);
    const { config, status } = opened.value;
    const port = status?.port ?? config.port ?? DEFAULT_PORT + 1;
    const addresses = discoverCompanionAddresses(port, config);

    if (options.json) {
      io.out(
        `${JSON.stringify(
          { config, configPath: companionConfigPath(home), port, addresses, listener: status },
          null,
          2,
        )}\n`,
      );
      return 0;
    }

    io.out(
      [
        status
          ? `Companion mode enabled: listening on ${endpoint(status)}.`
          : 'Companion mode enabled. It opens when Salidium starts: npx salidium start --no-open',
        ...(addresses.urls.length > 0 ? [`Addresses: ${addresses.urls.join(', ')}`] : []),
        'Pair a device with: npx salidium companion pair',
        '',
      ].join('\n'),
    );
    return 0;
  }

  if (sub === 'disable') {
    const config = disableCompanionMode(home);
    const status = await daemon.apply();
    if (options.json) {
      io.out(
        `${JSON.stringify({ config, configPath: companionConfigPath(home), listener: status ?? null }, null, 2)}\n`,
      );
      return 0;
    }
    io.out(
      'Companion mode disabled. Paired devices are disconnected, and no other device can reach Salidium.\n',
    );
    return 0;
  }

  if (sub === 'pair') {
    const parsed = parseOptions(argv);
    if (!parsed.ok) return report(parsed.refusal, options.json, io);
    const paired = await pairCompanion(
      home,
      parsed.value.name,
      parsed.value.request,
      { ...options, daemon },
      io,
    );
    if (!paired.ok) return report(paired.refusal, options.json, io);
    io.out(
      options.json
        ? `${JSON.stringify(paired.value, null, 2)}\n`
        : pairingLines(paired.value).join('\n'),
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
      io.out('No companion credentials. Pair a device with: npx salidium companion pair\n');
      return 0;
    }
    const idWidth = 12;
    io.out(
      `${'ID'.padEnd(idWidth)}  ${'STATUS'.padEnd(10)}  ${'CREATED'.padEnd(16)}  NAME\n${credentials
        .map((c) => {
          const status = c.revokedAt ? 'revoked' : 'active';
          return `${c.id.padEnd(idWidth)}  ${status.padEnd(10)}  ${localTime(c.createdAt).padEnd(16)}  ${c.name}`;
        })
        .join('\n')}\n`,
    );
    return 0;
  }

  if (sub === 'revoke') {
    const id = args[0];
    if (!id) {
      io.err('Specify a credential ID to revoke: npx salidium companion revoke ID\n');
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
    io.out(`Revoked companion credential ${id}. That device is disconnected.\n`);
    return 0;
  }

  if (sub === 'status') {
    const config = loadCompanionConfig(home);
    const credentials = listCompanionCredentials(home);
    const activeCount = credentials.filter((c) => !c.revokedAt).length;
    const status = await daemon.status();
    const listening = status?.state === 'listening' ? status : undefined;
    const port = listening?.port ?? config.port ?? (readDaemonJson(home)?.port ?? DEFAULT_PORT) + 1;
    // Addresses nothing answers on are not addresses, whatever the configuration says.
    const addresses = listening ? discoverCompanionAddresses(port, config) : { urls: [] };

    if (options.json) {
      io.out(
        `${JSON.stringify(
          {
            enabled: config.enabled,
            bindHost: companionBindHost(config),
            port,
            encrypted: companionScheme(config) === 'https',
            listener: status ?? null,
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

    const state = !config.enabled
      ? 'disabled. No other device can reach Salidium.'
      : listening
        ? `enabled, listening on ${endpoint(listening)}`
        : status?.state === 'failed'
          ? `enabled, but not listening. ${listenFailure(status)}`
          : 'enabled, but Salidium is not running or does not answer';
    io.out(
      [
        `Companion mode: ${state}`,
        `Paired devices: ${activeCount}`,
        ...(addresses.urls.length > 0 ? [`Addresses: ${addresses.urls.join(', ')}`] : []),
        '',
      ].join('\n'),
    );
    return 0;
  }

  io.err(`Unknown companion subcommand: ${sub}\n\n${COMPANION_HELP}`);
  return 2;
}
