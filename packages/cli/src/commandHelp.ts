import { CHECK_SESSION_HELP } from './commands/checkSession.ts';
import { COMPANION_HELP } from './commands/companion.ts';
import { SETUP_HELP } from './commands/setup.ts';

/*
 * What is decided before a command runs: whether a person only asked what it does, and whether they
 * misspelled an option of a command that changes other programs' settings.
 */

const OWN_HELP: Record<string, string> = {
  'check-session': CHECK_SESSION_HELP,
  check: CHECK_SESSION_HELP,
  'verify-turn': CHECK_SESSION_HELP,
  companion: COMPANION_HELP,
  setup: SETUP_HELP,
};

/** The help is written with the short name, which `npx` does not put on the PATH. */
export const SHORT_NAME_NOTE = 'Without an install, type npx salidium in place of salidium.';

const EVERYWHERE = ['--yes', '-y', '--no-open', '--json', '--quiet', '--no-resume'];

/** The options of the commands that write to an agent's settings or to the login items. */
const INSTALLER_OPTIONS: Record<string, readonly string[]> = {
  'install-hooks': [],
  'uninstall-hooks': [],
  service: [],
  uninstall: [],
  setup: ['--companion', '--no-companion', '--stack', '--name', '--url', '--no-daemon'],
  hook: [
    '--dry-run',
    '--config-dir',
    '--command',
    '--agent-hooks',
    '--fail-on-risk',
    '--uninstall',
    '--shared-hooks',
    '--remote',
  ],
  mcp: [
    '--dry-run',
    '--config-dir',
    '--command',
    '--with-guardrails',
    '--guardrails',
    '--agent-hooks',
    '--fail-on-risk',
  ],
};

const UNSUPPORTED_GLOBAL_FLAGS: Record<string, readonly string[]> = {
  'install-hooks': ['--json', '--quiet'],
  'uninstall-hooks': ['--json', '--quiet'],
  uninstall: ['--json', '--quiet'],
  explanations: ['--json', '--quiet'],
  retention: ['--json', '--quiet'],
};

function words(argv: readonly string[]): string[] {
  return argv.filter((value) => !value.startsWith('-'));
}

/** The help to print instead of running anything, when `--help` or `-h` is anywhere in `argv`. */
export function requestedHelp(argv: readonly string[], everything: string): string | undefined {
  if (!argv.includes('--help') && !argv.includes('-h')) return undefined;
  const command = words(argv)[0];
  if (command === undefined) return everything;
  const own = Object.hasOwn(OWN_HELP, command) ? OWN_HELP[command] : undefined;
  if (own) return `${own}\n${SHORT_NAME_NOTE}\n`;
  const lines: string[] = [];
  let inside = false;
  for (const line of everything.split('\n')) {
    // A line with two spaces starts an entry, deeper ones belong to it, and a blank one ends them.
    if (!line.startsWith('   ')) inside = `${line} `.startsWith(`  salidium ${command} `);
    if (inside) lines.push(line);
  }
  return lines.length > 0
    ? `Usage:\n${lines.join('\n')}\n\nAll commands: salidium --help\n${SHORT_NAME_NOTE}\n`
    : everything;
}

function supportsDryRun(
  command: string | undefined,
  action: string | undefined,
  argv: readonly string[],
): boolean {
  if (command === 'mcp') return true;
  if (command === 'hook') return true;
  if ((command === 'maintenance' || command === 'storage') && action === 'optimize') return true;
  if (command === 'doctor' && argv.includes('--bundle')) return true;
  return false;
}

/** The first option an installer does not have. It would otherwise do its work without a word. */
export function unknownInstallerOption(argv: readonly string[]): string | undefined {
  // Every command looks for the bare word, so with a value it would do what was to be previewed.
  const preview = argv.find((value) => value.startsWith('--dry-run='));
  if (preview !== undefined) return preview;
  const [command, action] = words(argv);
  // `salidium mcp` alone is the server, which agents start with whatever they were told to.
  if (command === 'mcp' && action === undefined) return undefined;
  if (argv.includes('--dry-run') && !supportsDryRun(command, action, argv)) return '--dry-run';
  if (command !== undefined && Object.hasOwn(UNSUPPORTED_GLOBAL_FLAGS, command)) {
    const blocked = UNSUPPORTED_GLOBAL_FLAGS[command] ?? [];
    const hit = argv.find((value) => blocked.includes(value.split('=')[0] ?? ''));
    if (hit !== undefined) return hit;
  }
  if (command === undefined || !Object.hasOwn(INSTALLER_OPTIONS, command)) return undefined;
  const known = [...EVERYWHERE, ...(INSTALLER_OPTIONS[command] ?? [])];
  return argv.find((value) => value.startsWith('-') && !known.includes(value.split('=')[0] ?? ''));
}
