import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { trustedPathEntries } from '@salidium/adapter-kit';
import { resolveOllamaEndpoint, resolveSalidiumHome } from '@salidium/daemon';

export const MACOS_DAEMON_LABEL = 'com.salidium.daemon';
export const MACOS_MENU_LABEL = 'com.salidium.menubar';

const MANIFEST_VERSION = 1 as const;
const SWIFT_SOURCE_NAME = 'SalidiumMenuBar.swift';
/**
 * What the menu bar program says about itself. It has no bundle, so this is built into it: without it
 * the menu bar, the Dock and Cmd+Tab show the name of the file. It names no identifier, because the
 * place of the window and the settings of its page are kept under the name of the file.
 */
const PROGRAM_INFO = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key>
  <string>Salidium</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key>
    <true/>
  </dict>
</dict>
</plist>
`;

interface CommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

export type ServiceCommandRunner = (command: string, args: string[]) => CommandResult;

export interface MacOSServiceSources {
  runtime: string;
  ui: string;
  menuSource: string;
}

export interface MacOSServiceOptions {
  home?: string;
  userHome?: string;
  platform?: NodeJS.Platform;
  uid?: number;
  environment?: NodeJS.ProcessEnv;
  currentScript?: string;
  nodeExecutable?: string;
  launchctl?: string;
  swiftc?: string;
  version?: string;
  sources?: MacOSServiceSources;
  run?: ServiceCommandRunner;
  now?: () => number;
}

export interface MacOSServicePaths {
  root: string;
  current: string;
  previous: string;
  runtime: string;
  ui: string;
  menuSource: string;
  menuBinary: string;
  daemonLauncher: string;
  menuLauncher: string;
  manifest: string;
  launchAgents: string;
  daemonPlist: string;
  menuPlist: string;
  daemonLog: string;
  menuLog: string;
}

export interface MacOSServiceState {
  supported: boolean;
  installed: boolean;
  /** Login items whose files were deleted with the Salidium folder. macOS still tries to start them. */
  leftBehind: boolean;
  /** The ownership manifest exists on disk but cannot be parsed or fails validation. */
  manifestInvalid: boolean;
  installedVersion: string | null;
  /** The Node.js that starts Salidium at login; null when the installation did not write it down. */
  nodeExecutable: string | null;
  /** It was written down and is not there any more, as after nvm removed that version. */
  nodeMissing: boolean;
  enabled: boolean;
  daemonLoaded: boolean;
  menuLoaded: boolean;
  paths: MacOSServicePaths;
}

export type ManagedDaemonKickstart =
  | { kind: 'not-installed' | 'disabled' }
  | { kind: 'started' }
  | { kind: 'failed'; message: string };

interface InstallationManifest {
  version: typeof MANIFEST_VERSION;
  salidiumVersion: string;
  installedAt: string;
  labels: [typeof MACOS_DAEMON_LABEL, typeof MACOS_MENU_LABEL];
  /** Installations by 0.9.0 and earlier do not have it. */
  nodeExecutable?: string;
}

export function macOSServiceRunner(
  environment: NodeJS.ProcessEnv = process.env,
): ServiceCommandRunner {
  // The compiler looks for programs of its own, and npx puts the ones of a project first.
  const path = trustedPathEntries({ environment, preserveSymlinks: true }).join(delimiter);
  return (command, args) => {
    const result = spawnSync(command, args, {
      encoding: 'utf8',
      timeout: 60_000,
      env: { ...environment, PATH: path || '/usr/bin:/bin' },
    });
    return {
      status: result.status,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
      error: result.error,
    };
  };
}

export function macOSServicePaths(home: string, userHome = homedir()): MacOSServicePaths {
  const root = join(home, 'service');
  const current = join(root, 'current');
  return {
    root,
    current,
    previous: join(root, 'previous'),
    runtime: join(current, 'salidium.mjs'),
    ui: join(current, 'ui'),
    menuSource: join(current, SWIFT_SOURCE_NAME),
    menuBinary: join(current, 'salidium-menubar'),
    daemonLauncher: join(current, 'launch-daemon.sh'),
    menuLauncher: join(current, 'launch-menubar.sh'),
    manifest: join(root, 'installation.json'),
    launchAgents: join(userHome, 'Library', 'LaunchAgents'),
    daemonPlist: join(userHome, 'Library', 'LaunchAgents', `${MACOS_DAEMON_LABEL}.plist`),
    menuPlist: join(userHome, 'Library', 'LaunchAgents', `${MACOS_MENU_LABEL}.plist`),
    daemonLog: join(home, 'daemon-startup.log'),
    menuLog: join(home, 'menu-bar.log'),
  };
}

/** XML text nodes in launchd plists are data, never markup. */
export function escapePlistText(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function plistArray(values: string[]): string {
  return `<array>\n${values.map((value) => `      <string>${escapePlistText(value)}</string>`).join('\n')}\n    </array>`;
}

function environmentPlist(environment: Record<string, string>): string {
  const entries = Object.entries(environment)
    .map(
      ([key, value]) =>
        `      <key>${escapePlistText(key)}</key>\n      <string>${escapePlistText(value)}</string>`,
    )
    .join('\n');
  return `<dict>\n${entries}\n    </dict>`;
}

/**
 * `Standard` and not `Background`: macOS holds the disk reads of a background job back while other
 * programs work, and a person waits for these pages. A read of a few hundred bytes then takes seconds.
 */
export function renderLaunchAgent(options: {
  label: string;
  programArguments: string[];
  environment: Record<string, string>;
  stdoutPath: string;
  stderrPath: string;
  aquaOnly?: boolean;
}): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapePlistText(options.label)}</string>
  <key>ProgramArguments</key>
  ${plistArray(options.programArguments)}
  <key>EnvironmentVariables</key>
  ${environmentPlist(options.environment)}
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ProcessType</key>
  <string>Standard</string>
  <key>ThrottleInterval</key>
  <integer>10</integer>
${options.aquaOnly ? '  <key>LimitLoadToSessionType</key>\n  <string>Aqua</string>\n' : ''}  <key>StandardOutPath</key>
  <string>${escapePlistText(options.stdoutPath)}</string>
  <key>StandardErrorPath</key>
  <string>${escapePlistText(options.stderrPath)}</string>
</dict>
</plist>
`;
}

function assertMacOS(platform: NodeJS.Platform): void {
  if (platform !== 'darwin')
    throw new Error('the always-on service and menu bar are currently available on macOS only');
}

function isRegularFile(path: string): boolean {
  try {
    const stat = lstatSync(path);
    return !stat.isSymbolicLink() && stat.isFile();
  } catch {
    return false;
  }
}

/** Our own login items after the folder with their files and ownership marker was deleted. */
function isLeftBehind(paths: MacOSServicePaths): boolean {
  if (existsSync(paths.root)) return false;
  const items = [
    [paths.daemonPlist, paths.daemonLauncher],
    [paths.menuPlist, paths.menuLauncher],
  ].filter(([plist = '']) => isRegularFile(plist));
  return (
    items.length > 0 &&
    items.every(([plist = '', launcher = '']) => {
      try {
        return readFileSync(plist, 'utf8').includes(
          `<string>${escapePlistText(launcher)}</string>`,
        );
      } catch {
        return false;
      }
    })
  );
}

function assertOwnedOrAbsent(paths: MacOSServicePaths): void {
  if (isLeftBehind(paths)) return;
  const hasManagedFiles =
    existsSync(paths.root) || existsSync(paths.daemonPlist) || existsSync(paths.menuPlist);
  if (hasManagedFiles && !existsSync(paths.manifest))
    throw new Error(
      `service files already exist without Salidium's ownership marker (${paths.manifest}); they were not changed`,
    );
  if (!existsSync(paths.manifest)) return;
  try {
    const manifest = JSON.parse(readFileSync(paths.manifest, 'utf8')) as InstallationManifest;
    if (
      manifest.version !== MANIFEST_VERSION ||
      manifest.labels?.[0] !== MACOS_DAEMON_LABEL ||
      manifest.labels?.[1] !== MACOS_MENU_LABEL
    )
      throw new Error('unexpected manifest');
  } catch {
    throw new Error(`service ownership marker is invalid (${paths.manifest}); nothing was changed`);
  }
}

function readManifest(paths: MacOSServicePaths): InstallationManifest | undefined {
  if (!existsSync(paths.manifest)) return undefined;
  try {
    const value = JSON.parse(readFileSync(paths.manifest, 'utf8')) as InstallationManifest;
    return value.version === MANIFEST_VERSION &&
      value.labels?.[0] === MACOS_DAEMON_LABEL &&
      value.labels?.[1] === MACOS_MENU_LABEL
      ? value
      : undefined;
  } catch {
    return undefined;
  }
}

function validateSource(path: string, kind: 'file' | 'directory', description: string): void {
  try {
    const stat = statSync(path);
    if (kind === 'file' ? stat.isFile() : stat.isDirectory()) return;
  } catch {
    // The single actionable error below covers missing and unreadable sources.
  }
  throw new Error(`${description} was not found at ${path}; run \`pnpm package\` and try again`);
}

export function resolveMacOSServiceSources(currentScript: string): MacOSServiceSources {
  const requested = resolve(currentScript);
  let script = requested;
  try {
    // npm exposes package bins through a prefix-level symlink. Resolve it before looking beside
    // the running bundle or `service install` cannot find the UI and native helper in a normal
    // global, prefix, or npx installation.
    script = realpathSync(requested);
  } catch {
    // Keep the requested path so the final diagnostic still names what the user launched.
  }
  const candidates = [dirname(script), join(dirname(script), '..', 'bundle')];
  for (const candidate of candidates) {
    const runtime = join(candidate, 'salidium.mjs');
    const ui = join(candidate, 'ui');
    const menuSources = [
      join(candidate, 'native', SWIFT_SOURCE_NAME),
      join(candidate, SWIFT_SOURCE_NAME),
    ];
    const menuSource = menuSources.find((path) => existsSync(path));
    if (existsSync(runtime) && existsSync(join(ui, 'index.html')) && menuSource)
      return { runtime, ui, menuSource };
  }
  throw new Error(
    `could not find Salidium's packaged runtime beside ${requested}; run \`pnpm package\` and try again`,
  );
}

function safePath(environment: NodeJS.ProcessEnv): string {
  const entries = trustedPathEntries({ environment, platform: 'darwin' });
  for (const required of ['/usr/bin', '/bin', '/usr/sbin', '/sbin']) {
    if (!entries.includes(required)) entries.push(required);
  }
  return entries.join(delimiter);
}

function atomicWrite(path: string, contents: string, mode: number, now: () => number): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.tmp-${process.pid}-${now()}`;
  try {
    writeFileSync(temporary, contents, { encoding: 'utf8', mode, flag: 'wx' });
    chmodSync(temporary, mode);
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function shellQuote(value: string): string {
  if (/[\r\n]/.test(value)) throw new Error('service paths must not contain newlines');
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function launcherScript(logPath: string, command: string, arguments_: string[]): string {
  const invocation = [command, ...arguments_].map(shellQuote).join(' ');
  return `#!/bin/sh
umask 077
LOG=${shellQuote(logPath)}
if [ -f "$LOG" ]; then
  SIZE=$(/usr/bin/stat -f%z "$LOG" 2>/dev/null || printf '0')
  case "$SIZE" in ''|*[!0-9]*) SIZE=0;; esac
  if [ "$SIZE" -ge 1048576 ]; then
    /bin/rm -f "$LOG.2"
    [ ! -f "$LOG.1" ] || /bin/mv "$LOG.1" "$LOG.2"
    /bin/mv "$LOG" "$LOG.1"
  fi
fi
exec ${invocation} >> "$LOG" 2>&1
`;
}

/** Prefer a stable PATH entry that resolves to this Node binary over a versioned Cellar path. */
export function resolveStableNodeExecutable(
  currentExecutable: string,
  environment: NodeJS.ProcessEnv = process.env,
): string {
  const current = resolve(currentExecutable);
  let target: string;
  try {
    target = realpathSync(current);
  } catch {
    return current;
  }
  const isEphemeral = (path: string) => /(^|\/)fnm_multishells(\/|$)/.test(path);
  const preferred = [
    '/opt/homebrew/bin',
    '/usr/local/bin',
    ...trustedPathEntries({
      environment,
      platform: 'darwin',
      preserveSymlinks: true,
    }),
  ];
  const seen = new Set<string>();
  for (const directory of preferred) {
    if (isEphemeral(directory)) continue;
    const candidate = join(directory, 'node');
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    try {
      if (statSync(candidate).isFile() && realpathSync(candidate) === target) return candidate;
    } catch {
      /* Try the next installation entry. */
    }
  }
  return isEphemeral(current) ? target : current;
}

function normalizedOptions(options: MacOSServiceOptions) {
  const environment = options.environment ?? process.env;
  const userHome = options.userHome ?? homedir();
  const home = options.home ?? resolveSalidiumHome(userHome, environment);
  const platform = options.platform ?? process.platform;
  const uid = options.uid ?? (platform === 'darwin' ? process.getuid?.() : 0);
  if (!Number.isInteger(uid) || (uid ?? -1) < 0)
    throw new Error('could not determine the current macOS user id');
  return {
    environment,
    userHome,
    home,
    platform,
    uid: uid as number,
    nodeExecutable:
      options.nodeExecutable === undefined
        ? resolveStableNodeExecutable(process.execPath, environment)
        : resolve(options.nodeExecutable),
    launchctl: options.launchctl ?? '/bin/launchctl',
    swiftc: options.swiftc ?? '/usr/bin/swiftc',
    version: options.version ?? '0.0.0',
    now: options.now ?? Date.now,
    run: options.run ?? macOSServiceRunner(environment),
    paths: macOSServicePaths(home, userHome),
  };
}

/**
 * Builds a complete versioned runtime before touching either LaunchAgent. The active directory is
 * swapped only after Swift compilation succeeds, so a compiler error cannot break an installation
 * that is already running.
 */
export function prepareMacOSService(options: MacOSServiceOptions = {}): MacOSServicePaths {
  const resolved = normalizedOptions(options);
  assertMacOS(resolved.platform);
  assertOwnedOrAbsent(resolved.paths);
  const firstInstallation = !existsSync(resolved.paths.manifest);
  const sources =
    options.sources ?? resolveMacOSServiceSources(options.currentScript ?? process.argv[1] ?? '');
  validateSource(sources.runtime, 'file', 'packaged Salidium runtime');
  validateSource(sources.ui, 'directory', 'packaged Salidium UI');
  validateSource(sources.menuSource, 'file', 'native menu-bar source');
  validateSource(resolved.nodeExecutable, 'file', 'Node.js runtime');
  validateSource(resolved.swiftc, 'file', 'Swift compiler');

  mkdirSync(resolved.home, { recursive: true, mode: 0o700 });
  chmodSync(resolved.home, 0o700);
  mkdirSync(resolved.paths.root, { recursive: true, mode: 0o700 });
  chmodSync(resolved.paths.root, 0o700);
  const staging = join(resolved.paths.root, `.installing-${process.pid}-${resolved.now()}`);
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true, mode: 0o700 });
  try {
    cpSync(sources.runtime, join(staging, 'salidium.mjs'));
    chmodSync(join(staging, 'salidium.mjs'), 0o700);
    writeFileSync(
      join(staging, 'package.json'),
      `${JSON.stringify({ name: 'salidium-service-runtime', private: true, version: resolved.version }, null, 2)}\n`,
      { encoding: 'utf8', mode: 0o600 },
    );
    cpSync(sources.ui, join(staging, 'ui'), { recursive: true });
    cpSync(sources.menuSource, join(staging, SWIFT_SOURCE_NAME));
    chmodSync(join(staging, SWIFT_SOURCE_NAME), 0o600);
    const menuBinary = join(staging, 'salidium-menubar');
    const programInfo = join(staging, 'Info.plist');
    writeFileSync(programInfo, PROGRAM_INFO, { encoding: 'utf8', mode: 0o600 });
    const compiled = resolved.run(resolved.swiftc, [
      '-swift-version',
      '5',
      '-O',
      '-framework',
      'AppKit',
      '-framework',
      'Foundation',
      '-framework',
      'WebKit',
      ...['-sectcreate', '__TEXT', '__info_plist', programInfo].flatMap((word) => [
        '-Xlinker',
        word,
      ]),
      join(staging, SWIFT_SOURCE_NAME),
      '-o',
      menuBinary,
    ]);
    if (compiled.status !== 0 || !existsSync(menuBinary)) {
      const detail =
        compiled.error?.message ?? compiled.stderr.trim() ?? 'compiler returned no binary';
      throw new Error(`could not build the native menu-bar helper: ${detail}`);
    }
    chmodSync(menuBinary, 0o700);
    const stagedDaemonLauncher = join(staging, 'launch-daemon.sh');
    const stagedMenuLauncher = join(staging, 'launch-menubar.sh');
    writeFileSync(
      stagedDaemonLauncher,
      launcherScript(resolved.paths.daemonLog, resolved.nodeExecutable, [
        resolved.paths.runtime,
        'daemon',
      ]),
      { encoding: 'utf8', mode: 0o700 },
    );
    chmodSync(stagedDaemonLauncher, 0o700);
    writeFileSync(
      stagedMenuLauncher,
      launcherScript(resolved.paths.menuLog, resolved.paths.menuBinary, [
        '--home',
        resolved.home,
        '--node',
        resolved.nodeExecutable,
        '--cli',
        resolved.paths.runtime,
        '--node-gone',
        nodeGoneSentence(resolved.nodeExecutable),
      ]),
      { encoding: 'utf8', mode: 0o700 },
    );
    chmodSync(stagedMenuLauncher, 0o700);

    rmSync(resolved.paths.previous, { recursive: true, force: true });
    if (existsSync(resolved.paths.current))
      renameSync(resolved.paths.current, resolved.paths.previous);
    try {
      renameSync(staging, resolved.paths.current);
    } catch (error) {
      if (!existsSync(resolved.paths.current) && existsSync(resolved.paths.previous))
        renameSync(resolved.paths.previous, resolved.paths.current);
      throw error;
    }

    const path = safePath(resolved.environment);
    const commonEnvironment: Record<string, string> = {
      HOME: resolved.userHome,
      SALIDIUM_HOME: resolved.home,
      PATH: path,
    };
    for (const key of [
      'SALIDIUM_PORT',
      'SALIDIUM_HISTORY_DAYS',
      'SALIDIUM_NO_GIT',
      'SALIDIUM_EXPLAIN',
      'SALIDIUM_EXPLAINER',
      'SALIDIUM_EXPLAIN_MODEL',
      'SALIDIUM_LOG',
      'SALIDIUM_EXTRA_CLAUDE_DIRS',
      'SALIDIUM_EXTRA_CODEX_HOMES',
      'SALIDIUM_EXTRA_OPENCODE_STORES',
      // Where the agents themselves keep their settings and sessions.
      'CLAUDE_CONFIG_DIR',
      'CODEX_HOME',
      'XDG_DATA_HOME',
    ]) {
      const value = resolved.environment[key];
      if (value !== undefined) commonEnvironment[key] = value;
    }
    // Only an address that explanations may use, written as they read it. Another is left out.
    const ollama = resolveOllamaEndpoint(resolved.environment);
    if (resolved.environment.OLLAMA_HOST?.trim() && ollama.ok)
      commonEnvironment.OLLAMA_HOST = ollama.label;
    const manifest: InstallationManifest = {
      version: MANIFEST_VERSION,
      salidiumVersion: resolved.version,
      installedAt: new Date(resolved.now()).toISOString(),
      labels: [MACOS_DAEMON_LABEL, MACOS_MENU_LABEL],
      nodeExecutable: resolved.nodeExecutable,
    };
    // The marker precedes the LaunchAgents so an interrupted first install remains repairable and
    // is never mistaken for somebody else's file on the next attempt.
    atomicWrite(
      resolved.paths.manifest,
      `${JSON.stringify(manifest, null, 2)}\n`,
      0o600,
      resolved.now,
    );
    atomicWrite(
      resolved.paths.daemonPlist,
      renderLaunchAgent({
        label: MACOS_DAEMON_LABEL,
        programArguments: [resolved.paths.daemonLauncher],
        environment: {
          ...commonEnvironment,
          SALIDIUM_LOG_FILE: join(resolved.home, 'daemon.log'),
        },
        stdoutPath: '/dev/null',
        stderrPath: '/dev/null',
      }),
      0o600,
      resolved.now,
    );
    atomicWrite(
      resolved.paths.menuPlist,
      renderLaunchAgent({
        label: MACOS_MENU_LABEL,
        programArguments: [resolved.paths.menuLauncher],
        environment: commonEnvironment,
        stdoutPath: '/dev/null',
        stderrPath: '/dev/null',
        aquaOnly: true,
      }),
      0o600,
      resolved.now,
    );
    return resolved.paths;
  } finally {
    rmSync(staging, { recursive: true, force: true });
    if (firstInstallation && !existsSync(resolved.paths.manifest))
      rmSync(resolved.paths.root, { recursive: true, force: true });
  }
}

function commandFailure(action: string, result: CommandResult): Error {
  const detail = result.error?.message ?? result.stderr.trim() ?? result.stdout.trim();
  return new Error(`${action} failed${detail ? `: ${detail}` : ''}`);
}

function target(uid: number, label: string): string {
  return `gui/${uid}/${label}`;
}

/** Whether macOS starts the daemon and the menu bar at the next login. What runs is not touched. */
function setAtLogin(
  { run, launchctl, uid }: ReturnType<typeof normalizedOptions>,
  to: 'enable' | 'disable',
): void {
  for (const label of [MACOS_DAEMON_LABEL, MACOS_MENU_LABEL]) {
    const result = run(launchctl, [to, target(uid, label)]);
    if (result.status !== 0)
      throw commandFailure(`${to === 'enable' ? 'enabling' : 'disabling'} ${label}`, result);
  }
}

function bootoutIfLoaded(
  run: ServiceCommandRunner,
  launchctl: string,
  uid: number,
  label: string,
): void {
  if (run(launchctl, ['print', target(uid, label)]).status !== 0) return;
  const removed = run(launchctl, ['bootout', target(uid, label)]);
  if (removed.status !== 0) throw commandFailure(`stopping ${label}`, removed);
}

export function activateMacOSService(options: MacOSServiceOptions = {}): MacOSServicePaths {
  const resolved = normalizedOptions(options);
  assertMacOS(resolved.platform);
  assertOwnedOrAbsent(resolved.paths);
  if (!existsSync(resolved.paths.manifest))
    throw new Error('the macOS service is not installed; run `npx salidium service install` first');

  bootoutIfLoaded(resolved.run, resolved.launchctl, resolved.uid, MACOS_MENU_LABEL);
  bootoutIfLoaded(resolved.run, resolved.launchctl, resolved.uid, MACOS_DAEMON_LABEL);
  setAtLogin(resolved, 'enable');
  const daemon = resolved.run(resolved.launchctl, [
    'bootstrap',
    `gui/${resolved.uid}`,
    resolved.paths.daemonPlist,
  ]);
  if (daemon.status !== 0) throw commandFailure('starting the Salidium login service', daemon);
  const menu = resolved.run(resolved.launchctl, [
    'bootstrap',
    `gui/${resolved.uid}`,
    resolved.paths.menuPlist,
  ]);
  if (menu.status !== 0) {
    bootoutIfLoaded(resolved.run, resolved.launchctl, resolved.uid, MACOS_DAEMON_LABEL);
    throw commandFailure('starting the Salidium menu bar', menu);
  }
  return resolved.paths;
}

/** Whether the files that the login items start are there, of this version, and can be started. */
export function runtimeIsInstalled(state: MacOSServiceState, version?: string): boolean {
  return (
    state.installed &&
    state.installedVersion === version &&
    !state.nodeMissing &&
    existsSync(state.paths.runtime) &&
    existsSync(state.paths.menuBinary)
  );
}

/**
 * Makes Salidium start at the next login and puts its icon into the menu bar at once. The daemon that
 * runs stays as it is: whoever asked for this looks at a page of it, and a new one has another key.
 */
export function startMacOSServiceAtLogin(options: MacOSServiceOptions = {}): void {
  const resolved = normalizedOptions(options);
  const before = inspectMacOSService(options);
  const isReady = runtimeIsInstalled(before, resolved.version);
  if (!isReady) prepareMacOSService(options);
  setAtLogin(resolved, 'enable');
  if (isReady && before.menuLoaded) return;
  const { run, launchctl, uid } = resolved;
  bootoutIfLoaded(run, launchctl, uid, MACOS_MENU_LABEL);
  const menu = run(launchctl, ['bootstrap', `gui/${uid}`, resolved.paths.menuPlist]);
  if (menu.status === 0) return;
  // Whoever is told that it failed finds it off, and not on at the next login.
  setAtLogin(resolved, 'disable');
  throw commandFailure('starting the Salidium menu bar', menu);
}

/** Salidium does not start at the next login, and its icon goes. The daemon that runs stays. */
export function leaveMacOSServiceAtLogin(options: MacOSServiceOptions = {}): void {
  const resolved = normalizedOptions(options);
  assertMacOS(resolved.platform);
  assertOwnedOrAbsent(resolved.paths);
  setAtLogin(resolved, 'disable');
  bootoutIfLoaded(resolved.run, resolved.launchctl, resolved.uid, MACOS_MENU_LABEL);
}

export function disableMacOSService(options: MacOSServiceOptions = {}): MacOSServicePaths {
  const resolved = normalizedOptions(options);
  assertMacOS(resolved.platform);
  assertOwnedOrAbsent(resolved.paths);
  setAtLogin(resolved, 'disable');
  bootoutIfLoaded(resolved.run, resolved.launchctl, resolved.uid, MACOS_DAEMON_LABEL);
  bootoutIfLoaded(resolved.run, resolved.launchctl, resolved.uid, MACOS_MENU_LABEL);
  return resolved.paths;
}

export function uninstallMacOSService(options: MacOSServiceOptions = {}): MacOSServicePaths {
  const resolved = normalizedOptions(options);
  assertMacOS(resolved.platform);
  assertOwnedOrAbsent(resolved.paths);
  disableMacOSService(options);
  rmSync(resolved.paths.daemonPlist, { force: true });
  rmSync(resolved.paths.menuPlist, { force: true });
  rmSync(resolved.paths.root, { recursive: true, force: true });
  return resolved.paths;
}

function disabledLabels(output: string): Set<string> {
  const labels = new Set<string>();
  for (const line of output.split('\n')) {
    // launchctl has emitted both plist-style booleans and human-readable states across macOS
    // releases. In both forms the entry records an override away from the default enabled state.
    const match = /"([^"]+)"\s*=>\s*(?:true|disabled)\b/.exec(line);
    if (match?.[1]) labels.add(match[1]);
  }
  return labels;
}

/** Whether no file is at this path. A path that cannot be looked at is not called gone. */
function isGone(path: string): boolean {
  try {
    return !statSync(path).isFile();
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    return code === 'ENOENT' || code === 'ENOTDIR';
  }
}

export function inspectMacOSService(options: MacOSServiceOptions = {}): MacOSServiceState {
  const resolved = normalizedOptions(options);
  const supported = resolved.platform === 'darwin';
  const manifestExists = existsSync(resolved.paths.manifest);
  const manifest = readManifest(resolved.paths);
  const manifestInvalid = manifestExists && manifest === undefined;
  const installed = manifest !== undefined;
  if (!supported || !installed)
    return {
      supported,
      installed,
      leftBehind: supported && isLeftBehind(resolved.paths),
      manifestInvalid: supported && manifestInvalid,
      installedVersion: manifest?.salidiumVersion ?? null,
      nodeExecutable: null,
      nodeMissing: false,
      enabled: false,
      daemonLoaded: false,
      menuLoaded: false,
      paths: resolved.paths,
    };
  const written: unknown = manifest.nodeExecutable;
  const nodeExecutable = typeof written === 'string' && isAbsolute(written) ? written : null;
  const disabled = disabledLabels(
    resolved.run(resolved.launchctl, ['print-disabled', `gui/${resolved.uid}`]).stdout,
  );
  return {
    supported,
    installed,
    leftBehind: false,
    manifestInvalid: false,
    installedVersion: manifest?.salidiumVersion ?? null,
    nodeExecutable,
    nodeMissing: nodeExecutable !== null && isGone(nodeExecutable),
    enabled: installed && !disabled.has(MACOS_DAEMON_LABEL) && !disabled.has(MACOS_MENU_LABEL),
    daemonLoaded:
      resolved.run(resolved.launchctl, ['print', target(resolved.uid, MACOS_DAEMON_LABEL)])
        .status === 0,
    menuLoaded:
      resolved.run(resolved.launchctl, ['print', target(resolved.uid, MACOS_MENU_LABEL)]).status ===
      0,
    paths: resolved.paths,
  };
}

/** The commands say it, and the menu bar gets it at the installation, so that both say the same. */
const nodeGoneSentence = (node: string): string =>
  `Always-on mode cannot start Salidium any more, because its Node.js is gone (${node}). \`npx salidium service install\` repairs it.`;

/** What to say and to do when the Node.js of the login items is gone, or nothing when it is not. */
export function missingNodeAdvice(
  state: Pick<MacOSServiceState, 'nodeExecutable' | 'nodeMissing'>,
): string | undefined {
  return state.nodeMissing && state.nodeExecutable !== null
    ? nodeGoneSentence(state.nodeExecutable)
    : undefined;
}

/** Whether an installed service runtime cannot start this CLI version (missing Node or version mismatch). */
export function serviceRuntimeAdvice(
  state: Pick<
    MacOSServiceState,
    'installed' | 'installedVersion' | 'nodeExecutable' | 'nodeMissing'
  >,
  version?: string,
): string | undefined {
  if (!state.installed) return undefined;
  const advice = missingNodeAdvice(state);
  if (advice) return advice;
  if (!version || state.installedVersion === version) return undefined;
  return `the always-on runtime is ${state.installedVersion ?? 'unknown'}, but this CLI is ${version}; run \`npx salidium service install\` to update it`;
}

/** User-facing problem for orphaned items, invalid manifest, missing Node, or enabled version mismatch. */
export function serviceStateProblem(
  state: Pick<
    MacOSServiceState,
    | 'supported'
    | 'installed'
    | 'leftBehind'
    | 'manifestInvalid'
    | 'enabled'
    | 'installedVersion'
    | 'nodeExecutable'
    | 'nodeMissing'
    | 'paths'
  >,
  version?: string,
): string | undefined {
  if (!state.supported) return undefined;
  if (state.manifestInvalid)
    return `service ownership marker is invalid (${state.paths.manifest}); nothing was changed`;
  if (state.leftBehind)
    return 'Always-on login items were left behind after the Salidium folder was removed; run `npx salidium service uninstall` to clean them up.';
  if (!state.enabled) return undefined;
  return serviceRuntimeAdvice(state, version);
}

/** Why the login service cannot run the daemon of this CLI, or nothing. Ask before one is stopped. */
export function whyServiceCannotStart(options: MacOSServiceOptions = {}): string | undefined {
  const state = inspectMacOSService(options);
  if (!state.enabled) return undefined;
  return serviceRuntimeAdvice(state, options.version);
}

/** Starts a loaded, cleanly stopped LaunchAgent instead of escaping launchd supervision. */
export function kickstartManagedDaemon(options: MacOSServiceOptions = {}): ManagedDaemonKickstart {
  const resolved = normalizedOptions(options);
  if (resolved.platform !== 'darwin' || !existsSync(resolved.paths.manifest))
    return { kind: 'not-installed' };
  const state = inspectMacOSService(options);
  if (!state.enabled) return { kind: 'disabled' };
  const reason = whyServiceCannotStart(options);
  if (reason) return { kind: 'failed', message: reason };
  if (!state.daemonLoaded) {
    const loaded = resolved.run(resolved.launchctl, [
      'bootstrap',
      `gui/${resolved.uid}`,
      resolved.paths.daemonPlist,
    ]);
    if (loaded.status !== 0)
      return {
        kind: 'failed',
        message: commandFailure('loading the Salidium login service', loaded).message,
      };
  }
  const started = resolved.run(resolved.launchctl, [
    'kickstart',
    target(resolved.uid, MACOS_DAEMON_LABEL),
  ]);
  return started.status === 0
    ? { kind: 'started' }
    : {
        kind: 'failed',
        message: commandFailure('starting the supervised daemon', started).message,
      };
}

/** Only for user-facing diagnostics; never place secrets or daemon tokens in a LaunchAgent. */
/** With the button in the program the daemon that runs stays, and launchd starts the next one. */
export const daemonItemState = (state: Pick<MacOSServiceState, 'daemonLoaded' | 'enabled'>) =>
  state.daemonLoaded ? 'loaded' : state.enabled ? 'starts at the next login' : 'not loaded';

export function describeMacOSService(state: MacOSServiceState, currentVersion?: string): string[] {
  if (!state.supported) return ['Always-on mode: unavailable on this operating system'];
  if (state.manifestInvalid)
    return [
      `Always-on mode: invalid installation manifest (${state.paths.manifest})`,
      'Repair: inspect or remove the corrupt manifest, then run `npx salidium service install`',
    ];
  if (state.leftBehind)
    return [
      'Always-on mode: orphaned login items remain without service files',
      'Remove: npx salidium service uninstall',
    ];
  if (!state.installed)
    return ['Always-on mode: not installed', 'Install: npx salidium service install'];
  const advice = serviceRuntimeAdvice(state, currentVersion);
  return [
    `Always-on mode: ${state.enabled ? 'enabled' : 'disabled'}`,
    `Installed runtime: ${state.installedVersion ?? 'unknown'}`,
    `Daemon service: ${daemonItemState(state)}`,
    `Menu bar: ${state.menuLoaded ? 'loaded' : 'not loaded'}`,
    `Runtime: ${state.paths.current}`,
    `Node.js: ${state.nodeExecutable ?? 'not known'}`,
    `Login items: ${dirname(state.paths.daemonPlist)}`,
    ...(advice ? [advice] : []),
  ];
}
