import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { HistoryInUseError, type LoginStartControl, readDaemonJson } from '@salidium/daemon';
import type { LoginStart } from '@salidium/protocol';
import { alive, compareSemver, salidiumHome } from './commands/shared.ts';
import {
  inspectMacOSService,
  MACOS_DAEMON_LABEL,
  type MacOSServiceOptions,
  macOSServiceRunner,
  resolveMacOSServiceSources,
  runtimeIsInstalled,
} from './macosService.ts';

/** The private command behind the button. The compiler takes seconds, and the daemon has to answer. */
export const LOGIN_START_COMMAND = '__login-start';

const UNAVAILABLE: LoginStart = { state: 'unavailable', lacks: null };

/** macOS keeps a stand-in for the compiler at its path, and starting that opens a window. */
function hasDeveloperTools(options: MacOSServiceOptions): boolean {
  const run = options.run ?? macOSServiceRunner(options.environment);
  return run('/usr/bin/xcode-select', ['-p']).status === 0;
}

function hasSources(options: MacOSServiceOptions): boolean {
  if (options.sources) return true;
  try {
    resolveMacOSServiceSources(options.currentScript ?? '');
    return true;
  } catch {
    return false;
  }
}

export function loginStartState(options: MacOSServiceOptions): LoginStart {
  const state = inspectMacOSService(options);
  if (!state.supported || state.manifestInvalid) return UNAVAILABLE;
  if (state.installed && state.enabled) return { state: 'on', lacks: null };
  // Login items that belong to a Salidium with another folder are not ours to replace.
  const { daemonPlist, menuPlist } = state.paths;
  const isForeign = existsSync(daemonPlist) || existsSync(menuPlist);
  if (!state.installed && !state.leftBehind && isForeign) return UNAVAILABLE;
  if (runtimeIsInstalled(state, options.version)) return { state: 'off', lacks: null };
  if (!hasSources(options)) return UNAVAILABLE;
  return { state: 'off', lacks: hasDeveloperTools(options) ? null : 'developer-tools' };
}

/** What starts at login is a copy. Whether that one is older than this program. */
export function loginCopyIsOlder(options: MacOSServiceOptions): boolean {
  const { enabled, manifestInvalid, installedVersion } = inspectMacOSService(options);
  if (!enabled || manifestInvalid || !installedVersion || !options.version) return false;
  return compareSemver(installedVersion, options.version) === -1;
}

/** The button in the setup and in Settings, for a daemon that runs out of the packaged program. */
export function loginStartControl(options: MacOSServiceOptions): LoginStartControl {
  let last = Promise.resolve();
  const change = (on: boolean) =>
    new Promise<void>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [...process.execArgv, options.currentScript ?? '', LOGIN_START_COMMAND, on ? 'on' : 'off'],
        { stdio: ['ignore', 'ignore', 'pipe'], env: options.environment ?? process.env },
      );
      let said = '';
      child.stderr.setEncoding('utf8').on('data', (text: string) => {
        said = `${said}${text}`.slice(-2_000);
      });
      child.once('error', reject);
      child.once('close', (code) => {
        if (code === 0) resolve();
        else reject(new Error(said.trim() || `it ended with ${code}`));
      });
    });
  return {
    state: () => loginStartState(options),
    set(on) {
      // One after the other, or two would write the same files.
      const next = last.then(() => change(on));
      last = next.catch(() => {});
      return next;
    },
  };
}

/**
 * Whether macOS started this one at login while another still works here, such as one that outlived
 * the last logout. It then has to end well, or macOS starts it again every ten seconds.
 */
export async function anotherRunsAtLogin(error: unknown): Promise<boolean> {
  if (!(error instanceof HistoryInUseError)) return false;
  if (process.env.XPC_SERVICE_NAME !== MACOS_DAEMON_LABEL) return false;
  const other = readDaemonJson(salidiumHome);
  return other !== undefined && (await alive(other));
}
