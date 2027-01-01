/**
 * Which git this package starts.
 *
 * `npx`, a package script or a project can put a folder of the project in front of the PATH, and a
 * `git` in it would run with everything that this person may do. So the usual places come first.
 * After them the PATH is read with the rule of `trustedExecutable.ts` in `@salidium/adapter-kit`,
 * which this package cannot use. `packages/cli/src/gitProgram.test.ts` holds the two together.
 */
import { accessSync, constants, existsSync, realpathSync, type Stats, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';

const WINDOWS = process.platform === 'win32';

const APPLE = '/usr/bin/git';

/** Apple's git first: this user cannot overwrite it, and it is the version tested. */
const USUAL_PLACES: readonly string[] = WINDOWS
  ? [
      process.env.ProgramFiles && join(process.env.ProgramFiles, 'Git', 'cmd', 'git.exe'),
      process.env.LOCALAPPDATA &&
        join(process.env.LOCALAPPDATA, 'Programs', 'Git', 'cmd', 'git.exe'),
    ].filter((place): place is string => Boolean(place))
  : [
      APPLE,
      '/opt/homebrew/bin/git',
      '/usr/local/bin/git',
      '/home/linuxbrew/.linuxbrew/bin/git',
      '/run/current-system/sw/bin/git',
      '/nix/var/nix/profiles/default/bin/git',
      '/opt/local/bin/git',
    ];

export interface GitProgramOptions {
  /** The repository that is read. Nothing in it is started, and nothing beside it in its working tree. */
  repoRoot?: string;
  environment?: NodeJS.ProcessEnv;
  /** For tests: the places that are looked at before the PATH. */
  usualPlaces?: readonly string[];
}

function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function comparable(path: string): string {
  const value = path.replaceAll('\\', '/').replace(/\/+$/, '');
  return WINDOWS ? value.toLowerCase() : value;
}

/** The folder and every working tree above it, without the home folder and without the root. */
function projectFolders(folder: string, home: string): string[] {
  const start = real(folder);
  const found = [start];
  for (let at = dirname(start); ; at = dirname(at)) {
    if (existsSync(join(at, '.git'))) found.push(at);
    if (at === dirname(at)) break;
  }
  return found.map(comparable).filter((path) => !/^([a-z]:)?$/.test(path) && path !== home);
}

/** Whether somebody else can put a program there. Administrators and a group of one person may. */
function othersCanWrite({ mode, gid }: Stats): boolean {
  if (WINDOWS) return false; // The mode says nothing there.
  if ((mode & 0o002) !== 0) return true;
  const own = process.platform === 'darwin' ? 80 : process.getuid?.();
  return (mode & 0o020) !== 0 && gid !== own;
}

/** Where a Mac keeps the chosen developer tools, and where it looks when none were chosen. */
const TOOLS: readonly string[] = [
  '/var/db/xcode_select_link',
  '/Applications/Xcode.app/Contents/Developer',
  '/Library/Developer/CommandLineTools',
];

/**
 * The git of the developer tools on a Mac. `/usr/bin/git` only looks for this one and starts it, and
 * that takes twice as long as most questions to git. Undefined when somebody other than the system
 * can change it, or when it is not where it is expected: then `/usr/bin/git` has to find it.
 */
export function gitOfTools(places: readonly string[] = TOOLS, owner = 0): string | undefined {
  const tools = places.find((place) => existsSync(place));
  if (!tools) return undefined;
  try {
    const git = realpathSync(join(tools, 'usr', 'bin', 'git'));
    accessSync(git, constants.X_OK);
    const isSafe = [git, dirname(git)].every((path) => {
      const { uid, mode } = statSync(path);
      return uid === owner && (mode & 0o022) === 0;
    });
    return isSafe ? git : undefined;
  } catch {
    return undefined;
  }
}

/** A git that can be started, or the sentence that says why there is none. */
export function findGit(options: GitProgramOptions = {}): { git: string } | { why: string } {
  const usual = (options.usualPlaces ?? USUAL_PLACES).find((place) => existsSync(place));
  if (usual === APPLE && process.platform === 'darwin') return { git: gitOfTools() ?? usual };
  if (usual) return { git: usual };

  const environment = options.environment ?? process.env;
  const home = comparable(real(environment.HOME ?? environment.USERPROFILE ?? homedir()));
  const projects = [process.cwd(), ...(options.repoRoot ? [options.repoRoot] : [])].flatMap(
    (folder) => projectFolders(folder, home),
  );
  if (environment.BERRY_BIN_FOLDER) projects.push(comparable(real(environment.BERRY_BIN_FOLDER)));
  const ofProject = (path: string): boolean => {
    const value = comparable(path);
    return (
      /(^|\/)node_modules\/\.bin($|\/)/.test(value) ||
      /(^|\/)xfs-[0-9a-f]{8}($|\/)/.test(value) ||
      projects.some((folder) => value === folder || value.startsWith(`${folder}/`))
    );
  };

  let leftOut: string | undefined;
  for (const entry of (environment.PATH ?? '').split(delimiter)) {
    if (!entry) continue;
    const candidate = join(entry, WINDOWS ? 'git.exe' : 'git');
    try {
      accessSync(candidate, constants.X_OK);
      const git = realpathSync(candidate);
      if (!statSync(git).isFile()) continue;
      const folder = realpathSync(entry);
      if (
        isAbsolute(entry) &&
        ![entry, folder, git].some(ofProject) &&
        !othersCanWrite(statSync(folder))
      )
        return { git };
      leftOut ??= candidate;
    } catch {
      // No git there.
    }
  }
  return {
    why: leftOut
      ? `Salidium needs git, and does not start the one it found: ${leftOut}. The project, or another person on this computer, could have put it there. Install git with the package manager of your system or from git-scm.com, and run this again.`
      : 'Salidium needs git, and there is none in the PATH. Install git with the package manager of your system or from git-scm.com, and run this again.',
  };
}

/** The full path of git. Throws a sentence for the person when there is none to start. */
export function gitProgram(repoRoot?: string): string {
  const found = findGit(repoRoot === undefined ? {} : { repoRoot });
  if ('why' in found) throw new Error(found.why);
  return found.git;
}
