/**
 * Steps after which a file that went can be there again, though none of their words names it: an
 * install writes its lock file, a generator its folder, and Git puts back what it has. The files that
 * a step names are read in `commandWrites.ts`.
 */

/**
 * Out of what Git takes the files. `staged` and `last`: what is staged, and the last commit. `stash`
 * is the last commit too, until a `pop`. `other`: any commit, and `newer`: one on top of this one.
 */
export type GitSource = 'staged' | 'last' | 'stash' | 'pop' | 'other' | 'newer';

export interface MakesAgain {
  /**
   * `any`: a program that can write every file. `build`: one that writes only what is made out of the
   * source. `tool`: one that writes files of its own. `copy`: what is in another folder or an archive
   * comes here, and nobody knows its names.
   */
  by: GitSource | 'any' | 'build' | 'tool' | 'tests' | 'copy';
  /** The program, for some tools with the first of their words, as `cargo build` and `git pull`. */
  tool?: string;
  /** The files and folders that Git was asked for, or where the copies go. Absent: all. */
  within?: string[];
  /** Of `other`: the folder that `git checkout x` means when `x` is no branch. */
  folder?: string;
  /** The folder that is copied, and whether it is moved. */
  from?: string;
  moves?: true;
  /** It puts new files aside too, as `git stash -u` does. */
  takesNew?: true;
  place: number;
  needs?: number;
}

/**
 * What a step leaves for a later one without a change to a file. `stages`: what is staged is as the
 * files are, `unstages`: as in the last commit, and `rewinds`: that is another commit now.
 * `switches`: Git is on another branch, or a branch is another one.
 */
export interface Leaves {
  does:
    | 'stages'
    | 'unstages'
    | 'commits'
    | 'rewinds'
    | 'switches'
    | 'drops the stash'
    | 'folder'
    | 'no folder';
  /** The files and folders that it is about. Absent: all. Of `switches` the folder where it ran. */
  within?: string[];
  /**
   * The folder where a step about all ran, when the command had left the one where it began. `null`:
   * nobody knows which.
   */
  folder?: string | null;
  /** The branch, or `-` for the one before. Absent: nobody knows. */
  to?: string;
  /** That branch begins with this step: from the one before, or from a commit that is named. */
  begins?: 'here' | 'elsewhere';
  /** It stages only files that Git has already, as `git commit -a` does. */
  known?: true;
  place: number;
  needs?: number;
}

/** A step that shows which files are there and which are not. */
export interface Shows {
  /**
   * `kept`: what a commit holds. `merged` and `switched`: what is left then. `now`: a status.
   * `compared`: how two states differ, as `git log --name-status` tells it, and nothing of now.
   * `listed`: the names in a folder. `read`: it passes only when all these files are there.
   */
  how: 'kept' | 'merged' | 'switched' | 'now' | 'compared' | 'listed' | 'read';
  /** The folder in which it ran, and whether its names begin there and not at the root. */
  folder: string;
  fromHere?: true;
  files?: string[];
  place: number;
}

const INSTALLS =
  '(?:i|install|add|remove|rm|un|uninstall|up|update|upgrade|dedupe|import|link|lock|audit)$';

/** Files that a tool writes anew when they are missing. */
const LOCKS: ReadonlyArray<[file: RegExp, tool: RegExp]> = [
  [/(?:^|\/)(?:package-lock|npm-shrinkwrap)\.json$/, new RegExp(`^(?:npm|expo) ${INSTALLS}`)],
  [/(?:^|\/)pnpm-lock\.yaml$/, new RegExp(`^(?:pnpm|expo) ${INSTALLS}`)],
  [/(?:^|\/)yarn\.lock$/, new RegExp(`^yarn$|^(?:yarn|expo) ${INSTALLS}`)],
  [/(?:^|\/)bun\.lockb?$/, new RegExp(`^(?:bun|expo) ${INSTALLS}`)],
  [/(?:^|\/)Cargo\.lock$/, /^cargo (?!fmt|clean|search|login|new|init)/],
  [/(?:^|\/)uv\.lock$/, /^uv (?:run|sync|lock|add|remove|export|tree)$/],
  [/(?:^|\/)poetry\.lock$/, /^poetry (?:install|lock|add|remove|update|sync)$/],
  [/(?:^|\/)Pipfile\.lock$/, /^pipenv /],
  [/(?:^|\/)go\.sum$/, /^go (?:mod|get|work)$/],
  [/(?:^|\/)Package\.resolved$/, /^(?:swift|xcodebuild)\b/],
  [/(?:^|\/)Podfile\.lock$/, /^pod /],
  [/(?:^|\/)Gemfile\.lock$/, /^bundler?\b/],
  [/(?:^|\/)composer\.lock$/, /^composer /],
];
/** Builds and generators, whose work has its own folders or endings. */
const GENERATORS =
  /^(?:(?:npm|pnpm|yarn|bun) (?:i|install)$|g?make|just|task|rake|turbo|nx|lerna|gradlew?|mvnw?|dotnet|bazel|cmake|ninja|meson|sbt|swift|xcodebuild|cargo|orval|buf|kubb|vite|next|nuxt|astro)\b/;
const IS_GENERATED =
  /(?:^|\/)(?:_*gen(?:erated)?_*|codegen|autogen)\/|[._-](?:gen|generated|pb)\.\w+$/i;
/** Tests write the snapshots that are missing. */
export const SNAPSHOT = /\.snap$|(?:^|\/)(?:__(?:image_)?snapshots__|[^/]+-snapshots)\//;

/** Folders of what a build makes. Some projects keep files of their own there. */
export const BUILT = /(?:^|\/)(?:build|dist|out|target)\//;

/** Whether some program writes a file of this name again when it is missing, by custom. */
export const isRemade = (path: string): boolean =>
  SNAPSHOT.test(path) || IS_GENERATED.test(path) || LOCKS.some(([file]) => file.test(path));

/** Whether a step that is no work of Git writes files of this name. */
export function remakes({ by, tool = '' }: MakesAgain, path: string): boolean {
  if (SNAPSHOT.test(path)) return by === 'tests' || GENERATORS.test(tool);
  if (IS_GENERATED.test(path)) return GENERATORS.test(tool);
  return LOCKS.some(([file, writer]) => file.test(path) && writer.test(tool));
}

/** These are there to write source. A build leaves the source as it is. */
const WRITES_SOURCE = /(?:^|[:._/-])(?:re)?(?:gen|generate|codegen)(?=[:._/-]|$)/i;
const BUILDS = /(?:^|[:._/-])(?:re)?(?:builds?|compile|bundle|package|coverage)(?=[:._/-]|$)/i;
/** By custom a runner that is not told what to do builds. */
const BUILDS_ALL = /^(?:g?make|just|task|rake)(?: (?:all|install|dist))?$|(?:^|\/)setup\.py$/;
const MANAGER = /^(?:npm|pnpm|yarn|bun)$/;
const RUNNER = /^(?:g?make|just|task|rake|turbo|nx|lerna)$/;

/** What a program can make again, by its name and its words. */
export function makerOf(
  program: string,
  args: readonly string[],
): Pick<MakesAgain, 'by' | 'tool'>[] {
  const words = args.filter((arg) => !arg.startsWith('-'));
  const tool = [program, ...words.slice(0, 1)].join(' ');
  const targets =
    RUNNER.test(program) || (MANAGER.test(program) && !MANAGES.test(tool)) ? words : [];
  const isTool = GENERATORS.test(tool) || LOCKS.some(([, writer]) => writer.test(tool));
  const isAny = targets.some((word) => WRITES_SOURCE.test(word));
  const isBuild = targets.some((word) => BUILDS.test(word) || word === 'all');
  return [
    ...(isAny ? [{ by: 'any' as const }] : isBuild ? [{ by: 'build' as const }] : []),
    ...(isTool ? [{ by: 'tool' as const, tool }] : []),
  ];
}

/** They change or take away what is there, or work on what they are given. */
const ON_WHAT_IS_THERE =
  /^(?:xargs |find -exec )?(?:git )?(?:rm|unlink|rimraf|trash|del|clean|g?sed|perl|ruby|awk)\b|^find -delete$|^(?:prettier|eslint|stylelint|oxlint|markdownlint|rubocop|tslint|biome|gofmt|goimports|shfmt|ruff|black|isort|autopep8|rustfmt|swiftformat|vitest|jest|playwright)\b/;
const TIDIES =
  /(?:^|[\s:._/-])(?:clean|delete|remove|rm|uninstall|fix|format|fmt|lint)(?=[\s:._/-]|$)/;
/** What a package manager does itself: of the project it writes only its own files. */
const MANAGES = new RegExp(
  `^${MANAGER.source.slice(1, -1)} (?:version$|${INSTALLS})|^cargo (?!run)|^go (?:get|fmt)`,
);

/** Which missing files a step that writes can make, as it is told on the page. */
export function makesOf(what: string): 'any' | 'build' | 'nothing' {
  const words = what.replaceAll(' ', '/');
  if (ON_WHAT_IS_THERE.test(what) || MANAGES.test(what)) return 'nothing';
  if (WRITES_SOURCE.test(words)) return 'any';
  if (BUILDS.test(words) || BUILDS_ALL.test(what)) return 'build';
  return TIDIES.test(what) ? 'nothing' : 'any';
}
