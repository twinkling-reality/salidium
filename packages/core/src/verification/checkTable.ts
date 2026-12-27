import { blanked, type Node, readShell, stepsOf, type Word } from '../shell/readShell.ts';
import type { VerificationMethod } from '../state/runState.ts';
import { resolveFolder } from './folders.ts';
import { checkingScript, isNarrowed, reportsNothing } from './runArguments.ts';

/*
 * Which steps of a command check something. A program that is not in this table is no check, however
 * it is called: a check that nobody sees is missing on the page, and one that was none is a lie.
 *
 * The table in classifyCommand.ts is still asked for the files that a command changes.
 * checkTable.test.ts holds the two against each other, and names each difference.
 */

/** A program behind a check in a pipe, which may keep lines back. */
export interface Filter {
  program: string;
  words: readonly string[];
  /** Only one step prints into it. */
  alone: boolean;
}

/**
 * How much of what a step prints comes out in the record. Cut: it went through `tail` and the like,
 * or only a part of it. Later: it went into a file or a variable that the command names again. A
 * check stays so where no step is known that shows it.
 */
export type Shown = 'all' | 'cut' | 'later' | 'none';

/** One check of a command. What stands below `script` comes from the steps around it. */
export interface PlannedCheck {
  method: VerificationMethod;
  runner: string;
  /** partial: a path or a filter leaves tests out. unknown: the words do not tell, as `npm test`. */
  scope: 'full' | 'partial' | 'unknown';
  /** As `npm test`, without the folder and without the programs that only start it. */
  check: string;
  /** Where it runs. Null: the command names a place that cannot be read. Absent: not known. */
  folder?: string | null;
  /** A script of the project whose name says that it checks something. What it runs is not known. */
  script?: true;
  /**
   * Where it stands in the command, and where the last of its words ends. Both are the same where a
   * loop gave it its words, as `npm run $s`: then `check` alone names it.
   */
  place: number;
  to?: number;
  shown?: Shown;
  /** Stdout went to a pipe/filter/file that hides lines (even when stderr stayed visible for scripts). */
  wordsHidden?: true;
  /** Not where it ran, but where a step behind it shows the file or the variable: `cat out.log`. */
  elsewhere?: true;
  /** What it complains of does not come where its words come: `2>/dev/null`. */
  muted?: true;
  /** It stands in a loop. */
  again?: true;
  /** So often the words of its loops say that it runs. 0: they do not tell. */
  rounds?: number;
  /** Programs behind it in a pipe, or that show the file into which it prints. */
  through?: readonly Filter[];
}

interface Rule {
  method: VerificationMethod;
  runner: string;
  form: RegExp;
  /** What it runs is written in the project and not in the command. */
  isUnknown: boolean;
}

/** `words`: how the step begins, each word one blank behind the other. */
const rule = (
  method: VerificationMethod,
  runner: string,
  words = runner,
  more?: 'unknown',
): Rule => ({
  method,
  runner,
  form: new RegExp(`^(?:${words})(?=\\s|$)`),
  isUnknown: more === 'unknown',
});

/** A task that turbo runs in every package, alone or among others. */
const task = (names: string) => `turbo (?:run )?(?:\\S+ )*?(?:${names})`;
const script = (names: string) => `(?:npm|pnpm|yarn|bun) (?:run )?(?:${names})`;
const WITHOUT_TEST = '(?:.* )?(?:-x ?|--exclude-task[ =])(?::?[\\w-]+:)*test(?=\\s|$)';
const GRADLE_TEST =
  '(?:\\S+ )*?(?<! -x |--exclude-task )(?::[\\w:-]+:)?(?:test(?:[A-Z]\\w*)?|check)';
const SKIPS_TESTS = '.*-D(?:skipTests|maven\\.test\\.skip)(?:=true)?(?=\\s|$)';

/** The first one that fits counts. */
const RULES: readonly Rule[] = [
  rule('test', 'vitest'),
  rule('test', 'jest'),
  rule('test', 'playwright', 'playwright test'),
  rule('test', 'mocha'),
  rule('test', 'pytest', 'pytest|py\\.test'),
  rule('test', 'unittest'),
  rule('test', 'cargo', 'cargo (?:nextest run|test)'),
  rule('test', 'go', 'go test'),
  rule('test', 'xcodebuild', 'xcodebuild (?:.* )?test(?:-without-building)?'),
  rule('test', 'swift', 'swift test'),
  rule('test', 'dotnet', 'dotnet test'),
  rule('test', 'rspec'),
  rule('test', 'phpunit'),
  rule('test', 'mix', 'mix test'),
  rule('test', 'gradle', `gradlew? (?!${WITHOUT_TEST})${GRADLE_TEST}`),
  rule('test', 'maven', `mvnw? (?!${SKIPS_TESTS})(?:\\S+ )*?(?:test|verify|package|install)`),
  rule('test', 'deno', 'deno test'),
  rule('test', 'deno', 'deno task test(?::[\\w:-]+)?', 'unknown'),
  rule('test', 'turbo', task('test'), 'unknown'),
  rule('test', 'node-test', 'node (?:--\\S+ )*--test'),
  rule('typecheck', 'tsc'),
  rule('typecheck', 'mypy'),
  rule('typecheck', 'pyright'),
  rule('typecheck', 'deno', 'deno check'),
  rule('typecheck', 'turbo', task('typecheck|type-check|tsc'), 'unknown'),
  rule('lint', 'eslint'),
  rule('lint', 'biome', 'biome (?:check|lint|ci)'),
  rule('lint', 'ruff', 'ruff (?:check|format --check)'),
  rule('lint', 'clippy', 'cargo clippy'),
  rule('lint', 'golangci-lint', 'golangci-lint run'),
  rule('lint', 'deno', 'deno lint'),
  rule('lint', 'turbo', task('lint'), 'unknown'),
  rule('build', 'turbo', task('build'), 'unknown'),
  rule('build', 'gradle', 'gradlew? (?:\\S+ )*?(?::[\\w:-]+:)?(?:build|assemble\\w*)'),
  rule('build', 'maven', 'mvnw? (?:\\S+ )*?(?:compile|package|install|verify)'),
  rule('build', 'cargo-build', 'cargo (?:build|check)'),
  rule('build', 'go-build', 'go (?:build|vet)'),
  rule('build', 'xcodebuild'),
  rule('build', 'swift-build', 'swift build'),
  rule('build', 'vite-build', 'vite build'),
  rule('test', 'make', 'g?make (?:\\S+ )*(?:tests?|check)'),
  rule('lint', 'make', 'g?make (?:\\S+ )*lint'),
  rule('typecheck', 'make', 'g?make (?:\\S+ )*type-?check'),
  rule('build', 'make', 'g?make(?: -\\S+)*(?: (?:all|build|compile))?(?=\\s*$)'),
  // The name of a script says what it is for. Which program it runs is seen in what that prints.
  rule('test', 'npm-script', script('test(?::[\\w:-]+)?'), 'unknown'),
  rule('typecheck', 'npm-script', script('typecheck|type-check|tsc'), 'unknown'),
  rule('lint', 'npm-script', script('lint'), 'unknown'),
  rule('build', 'npm-script', script('build'), 'unknown'),
  // What it checks nobody can tell, so its pass vouches for nothing. Its failure still counts.
  rule(
    'other',
    'npm-script',
    '(?:npm|pnpm|yarn|bun) (?:run (?:checks?|ci)|(?:run )?(?:check|verify|validate))(?::[\\w:-]+)?',
    'unknown',
  ),
];

const A_SCRIPT = rule('test', 'script', '.*');

/** Most steps fit none of them, and one pattern says so faster than fifty. */
const ANY_RULE = new RegExp(RULES.map(({ form }) => form.source).join('|'));

/**
 * The first words of these rows, and what is in the name of a script that checks something. Not
 * `node`, because `node --test` is found by its second word, and most that it runs is no check.
 */
const A_NAME = new RegExp(
  `\\b(?:${[
    'vitest|jest|playwright|mocha|pytest|py\\.test|unittest|cargo|go|xcodebuild|swift|dotnet|rspec',
    'phpunit|mix|gradlew?|mvnw?|deno|turbo|tsc|mypy|pyright|eslint|biome|ruff|golangci-lint',
    'vite|g?make|npm|pnpm|yarn|bun',
  ].join('|')})\\b|(?:tests?|checks?|verify|validate|ci|specs?|suite|e2e|qa)(?=[\\W_]|$)`,
  'i',
);
/**
 * A quick look whether a command can hold a check. Most hold none, and reading them all as a shell
 * does would take most of the time of a long session.
 */
export const mayCheck = (command: string): boolean => A_NAME.test(command);

/** The row of a program in this table, also when it checks nothing this time, as `tsc --version`. */
export const ruleFor = (text: string): Rule | undefined =>
  ANY_RULE.test(text) ? RULES.find(({ form }) => form.test(text)) : undefined;

/** With these words a runner starts no check. runArguments.ts knows those that many of them share. */
const CHECKS_NOTHING: Readonly<Record<string, RegExp>> = {
  // They remove what an earlier build made.
  tsc: / --clean(?=\s|$)/,
  jest: / --clearCache(?=\s|$)/,
  ruff: / --show-(?:files|settings)(?=\s|$)/,
  // It builds the tests and starts none.
  go: / -c(?=\s|$)/,
  // It calls all that it would make new, and makes nothing.
  make: / (?:-t|--touch)(?=\s|$)/,
  // The shell only looks for errors in how the script is written.
  script: /^(?:\S*\/)?(?:ba|z|da|k)?sh (?:-\S+ )*-[a-z]*n[a-z]*(?=\s)/,
  // A dry run.
  gradle: / -m(?=\s|$)/,
  mix: / --only none(?=\s|$)/,
  swift: /^swift test list(?=\s|$)/,
  'swift-build': / --show-bin-path(?=\s|$)/,
};

/** It goes on and waits for changes, so it never comes to a result. */
const WATCHES =
  /(?:^|\s)(?:--watch(?!=false)(?:=\S+)?|--watchAll(?!=false)|-w)(?=\s|$)|^(?:npm|pnpm|yarn|bun|deno) (?:run |task )?\w+(?::[\w-]+)*:watch(?=[:\s]|$)/;

/** What a package manager does itself. Any other word behind it is a program or a script. */
const OF_THE_MANAGER = new Set(
  `run test t tst lint build typecheck type-check check verify validate start dev exec dlx x
  add install i remove rm update up create init publish link why ls list outdated audit view info
  config cache store setup env patch`.split(/\s+/),
);

/** Programs that start another one: how many plain words, and which options with a value, come first. */
const STARTERS: Readonly<Record<string, { words: number; valued: string }>> = {
  timeout: { words: 1, valued: '-k -s --signal --kill-after' },
  gtimeout: { words: 1, valued: '-k -s --signal --kill-after' },
  time: { words: 0, valued: '-f -o' },
  env: { words: 0, valued: '-u -C --unset --chdir' },
  nice: { words: 0, valued: '-n' },
  nohup: { words: 0, valued: '' },
  stdbuf: { words: 0, valued: '-i -o -e' },
  caffeinate: { words: 0, valued: '-t -w' },
  command: { words: 0, valued: '' },
  builtin: { words: 0, valued: '' },
  exec: { words: 0, valued: '-a' },
  sudo: { words: 0, valued: '-u -g' },
};
/** Nobody writes more of them before one program. */
const MAX_STARTERS = 8;

const ASSIGNMENT = /^[A-Za-z_]\w*\+?=/;
/** Variables that change what a run prints or where it finds its programs, not what it checks. */
const HARMLESS_VARIABLE =
  /^(?:CI|NO_COLOR|FORCE_COLOR|CLICOLOR\w*|TERM|COLUMNS|LINES|LANG|LC_\w+|PATH|HOME|TMPDIR|NODE_ENV=test$|NODE_OPTIONS=["']?(?:\s*--(?:max-old-space-size|max-semi-space-size|stack-size|no-warnings|trace-warnings|no-deprecation|enable-source-maps|experimental-vm-modules)(?:=\d+)?)+["']?$|PYTHONPATH|npm_config_\w+|PYTHONUNBUFFERED|PYTHONDONTWRITEBYTECODE|RUST_BACKTRACE|DEBUG|NODE_NO_WARNINGS|PAGER|GIT_PAGER)(?:=|$)/;

/** What a step runs, behind `env`, `npx`, `timeout 60` and other programs that only start it. */
export interface Started {
  /** As it was written, with its folder. */
  program: string;
  args: readonly Word[];
  /** Folders that it was told to go to, in their order. */
  folders: readonly string[];
  /** Variables set for it that may change what it checks, as `E2E=1`. */
  settings: readonly string[];
  /** The manager and the packages that it was given, as `pnpm --filter api` and `npm -r`. */
  packages?: string;
}

/** Several rules ask the same step. */
const known = new WeakMap<readonly Word[], Started | undefined>();

export function startedBy(words: readonly Word[]): Started | undefined {
  if (!known.has(words)) known.set(words, readStart(words));
  return known.get(words);
}

function readStart(words: readonly Word[]): Started | undefined {
  const folders: string[] = [];
  const settings: string[] = [];
  const packages: string[] = [];
  let left = [...words];
  const at = (index: number) => left[index]?.raw ?? '';
  const take = () => left.shift()?.raw ?? '';
  const set = () => {
    const word = take();
    if (!HARMLESS_VARIABLE.test(word)) settings.push(word);
  };
  /** Goes past the options that stand here. */
  const pastOptions = (valued: RegExp) => {
    while (at(0).startsWith('-')) if (valued.test(take())) take();
  };
  for (let round = 0; round < MAX_STARTERS; round += 1) {
    while (ASSIGNMENT.test(at(0))) set();
    const starter = Object.hasOwn(STARTERS, at(0)) ? STARTERS[at(0)] : undefined;
    // `command -v vitest` only tells where that program is.
    const starts = left.length > 1 && !(at(0) === 'command' && /^-[vV]$/.test(at(1)));
    if (starter && starts) {
      take();
      for (let plain = starter.words; left.length > 0; ) {
        if (at(0).startsWith('-')) {
          const option = take();
          if (!starter.valued.split(' ').includes(option)) continue;
          const value = take();
          if (/^(?:-C|--chdir)$/.test(option)) folders.push(withoutQuotes(value));
        } else if (ASSIGNMENT.test(at(0))) set();
        else if (plain > 0) {
          plain -= 1;
          take();
        } else break;
      }
      continue;
    }
    const program = at(0);
    if (/^(?:npm|pnpm|yarn|bun)$/.test(program)) left = withoutPlaces(left, folders, packages);
    const word = withoutQuotes(at(1));
    const isOwnWord = word === '' || word.includes(':') || OF_THE_MANAGER.has(word);
    if (/^(?:npx|bunx)$/.test(program) || (program === 'yarn' && !isOwnWord)) {
      take();
      // `npx -p typescript tsc`: the package is a value and not the program.
      pastOptions(/^(?:-p|--package)$/);
    } else if (/^(?:pnpm|npm|bun)$/.test(program) && /^(?:exec|dlx|x)$/.test(word))
      left.splice(0, at(2) === '--' ? 3 : 2);
    // `pnpm vitest` runs a program of the project.
    else if (program === 'pnpm' && !isOwnWord) take();
    else if (/^(?:poetry|uv|pipenv)$/.test(program) && word === 'run') {
      left.splice(0, 2);
      pastOptions(/^(?:--with|--python|-p|--project|--extra|--group)$/);
    } else if (program === 'bundle' && word === 'exec') left.splice(0, 2);
    else if (/^(?:.*\/)?python[\d.]*$/.test(program)) {
      const module = moduleAt(left);
      if (module < 0) break;
      left.splice(0, module);
    } else if (/^(?:g?make|go|cargo)$/.test(program) && word === '-C') {
      folders.push(withoutQuotes(at(2)));
      left.splice(1, 2);
    } else break;
  }
  const [program, ...args] = left;
  return (
    program && {
      program: program.raw,
      args,
      folders,
      settings,
      ...(packages.length > 0 ? { packages: packages.join(' ') } : {}),
    }
  );
}

/** Where the module stands that Python runs, as in `python3 -W error -m pytest`. -1: it runs none. */
function moduleAt(words: readonly Word[]): number {
  for (let at = 1; at < words.length; at += 1) {
    const { raw } = words[at] as Word;
    if (/^-[bBdEiIOPqsSuvx]*m$/.test(raw)) return at + 1;
    if (!/^-(?!.*c$)./.test(raw)) return -1;
    if (/^-[WX]$/.test(raw)) at += 1;
  }
  return -1;
}

/** Takes the options out that tell a package manager where and in which packages it runs a script. */
function withoutPlaces(words: readonly Word[], folders: string[], packages: string[]): Word[] {
  const [first, ...rest] = words;
  if (!first) return [];
  const manager = first.raw;
  const out = [first];
  const choose = (...chosen: string[]) => {
    if (packages.length === 0) packages.push(manager);
    packages.push(...chosen);
  };
  /** Whether nothing but `run` came before. */
  let isBegin = true;
  for (let i = 0; i < rest.length; i += 1) {
    const word = rest[i] as Word;
    if (word.raw === '--') return [...out, ...rest.slice(i)];
    const [name = '', inline] = word.raw.split(/=(.*)/s);
    const value = () => {
      if (inline === undefined) i += 1;
      return inline ?? rest[i]?.raw ?? '';
    };
    if (/^(?:--prefix|--dir|--cwd|-C)$/.test(name)) folders.push(withoutQuotes(value()));
    else if (
      /^(?:--filter|--filter-prod|-F|--workspace)$/.test(name) ||
      (word.raw === '-w' && manager === 'npm')
    )
      choose(manager === 'npm' ? '-w' : '--filter', value());
    else if (manager === 'yarn' && isBegin && word.raw === 'workspace')
      choose('workspace', value());
    else if (manager === 'yarn' && isBegin && word.raw === 'workspaces') {
      if (rest[i + 1]?.raw === 'foreach') i += 1;
      choose('workspaces');
    } else if (/^(?:-r|--recursive|--workspaces|-ws)$/.test(name) && manager !== 'yarn')
      choose('-r');
    // Another option of the manager itself, as in `npm run -s test`.
    else if (isBegin && word.raw.startsWith('-')) continue;
    else {
      out.push(word);
      isBegin &&= word.raw === 'run';
    }
  }
  const [, short] = out;
  if (short && /^(?:t|tst)$/.test(short.raw) && /^p?npm$/.test(manager))
    out[1] = { ...short, text: 'test', raw: 'test' };
  return out;
}

const withoutQuotes = (text: string) => text.replace(/^(["'])(.*)\1$/s, '$2');

/** The words as the rules ask for them: the program without its folder, and no needless quotes. */
export const textOf = ({ program, args }: Started): string =>
  [
    program.slice(program.lastIndexOf('/') + 1),
    ...args.map(({ raw }) => raw.replace(/^(["'])([\w=:.,/@+-]+)\1$/, '$2')),
  ].join(' ');

/** Options that point a runner at another project than the folder it was started in. */
const PROJECT_OPTION =
  /\s(--manifest-path|--project|-p|--root|--rootDir|--rootdir|--package-path)(?:=|\s+)(\S+)/;
/** The same for Vitest, where `-r` is short for `--root`. Pytest calls a report so. */
const VITEST_PROJECT = /\s(--project|--root|-r)(?:=|\s+)(\S+)/;

function projectFolder(runner: string, text: string): string | undefined {
  if (!/^(?:tsc|cargo|cargo-build|clippy|vitest|jest|pytest|swift|swift-build)$/.test(runner))
    return undefined;
  const [, option = '', word = ''] =
    (runner === 'vitest' ? VITEST_PROJECT : PROJECT_OPTION).exec(text) ?? [];
  const target = withoutQuotes(word);
  // For the compiler it is always a path. Elsewhere a plain word is the name of a project.
  const mayBeName = runner !== 'tsc' && /^(?:-p|--project)$/.test(option);
  if (!target || (mayBeName && !/[./]/.test(target))) return undefined;
  if (!/\.(?:json|toml)$/.test(target)) return target;
  return target.includes('/') ? target.slice(0, target.lastIndexOf('/')) : '.';
}

/** `tests/run.sh`: here the folder says what the script is for. */
const RUNS_ITS_FOLDER =
  /^(?:(?:\S*\/)?(?:(?:ba|z|da|k)?sh|python[\d.]*|node|ruby|perl|php|tsx) (?:-\S+ )*)?(?:\S*\/)?(?:tests?|specs?|checks?|e2e)\/(?:run|all)(?:[_-](?:all|tests?))?(?:\.\w+)?(?=\s|$)/i;

/** How much of the project a check looks at, as far as its words tell. */
function scopeOf(
  { runner, method, isUnknown }: Rule,
  text: string,
  packages = '',
): PlannedCheck['scope'] {
  if (runner === 'script' || / (?:--filter|-w|workspace)(?: |$)/.test(packages)) return 'partial';
  // A pattern may fit all tests or some, and what lies in another project is not known.
  const isOpen =
    packages !== '' || / \S*[*?]/.test(text) || /\s(?:-p|--project)[ =]\.\.(?=\/|\s|$)/.test(text);
  if (isNarrowed(runner, method, isOpen ? text.replace(/ \S*[*?]\S*/g, '') : text))
    return 'partial';
  // Without a project the compiler takes the tsconfig.json of the folder. One that only refers to
  // others checks nothing at all.
  const isBare = runner === 'tsc' && !/\s(?:-p|--project|-b|--build)(?=[\s=]|$)/.test(text);
  return isUnknown || isOpen || isBare ? 'unknown' : 'full';
}

/** The check that a step runs, by its words. */
export function checkOf(
  words: readonly Word[],
  here: string | null | undefined,
): Omit<PlannedCheck, 'place'> | undefined {
  const started = startedBy(words);
  if (!started) return undefined;
  const { folders, packages, settings } = started;
  let text = textOf(started);
  let row = ruleFor(text);
  if (!row) {
    text = started.program.slice(0, started.program.lastIndexOf('/') + 1) + text;
    if (checkingScript(text) === undefined && !RUNS_ITS_FOLDER.test(text)) return undefined;
    row = A_SCRIPT;
  }
  const { method, runner } = row;
  if (reportsNothing(runner, text) || CHECKS_NOTHING[runner]?.test(text) || WATCHES.test(text))
    return undefined;
  const project = projectFolder(runner, text);
  let folder = here;
  for (const step of project ? [...folders, project] : folders)
    folder = resolveFolder(folder, step);
  const isManaged = /^(?:npm|pnpm|yarn|bun) /.test(text);
  const name = !packages
    ? text
    : isManaged
      ? text.replace(/^\S+/, packages)
      : `${packages} exec ${text}`;
  return {
    method,
    runner,
    scope: scopeOf(row, text, packages),
    check: [...settings.toSorted(), name].join(' '),
    ...(folder === undefined ? {} : { folder }),
    ...(row === A_SCRIPT ? { script: true as const } : {}),
  };
}

/** Runs the program of the check itself, and no script of the project. */
export const isDirect = ({ script, runner }: Pick<PlannedCheck, 'script' | 'runner'>) =>
  !script && !/^(?:npm-script|make|turbo)$/.test(runner);

/** Whether the text of a script runs only programs that start no other script. */
export function runsNoScript(text: string): boolean {
  const tree = readShell(text);
  return (
    !tree.damaged &&
    [...stepsOf(tree)].every(({ words }) => {
      const check = checkOf(words, undefined);
      if (check) return isDirect(check);
      return /^(?:echo|rm|mkdir|cp|mv|rimraf|del-cli)$/.test(words[0]?.raw ?? '');
    })
  );
}

/** The command of Git and its words, without what stands before it, as `-C x` and `--no-pager`. */
export function gitWords(words: readonly string[]): readonly string[] {
  let at = 0;
  while (words[at]?.startsWith('-'))
    at += /^(?:-[cC]|--git-dir|--work-tree|--namespace)$/.test(words[at] ?? '') ? 2 : 1;
  return words.slice(at);
}

export interface GitWork {
  commit?: { amend: boolean };
  push?: true;
}

/**
 * Whether a step commits or pushes. A search for "git push", a message that mentions it, a dry run
 * and a request for help do neither.
 */
export function gitWorkOf(node: Node): GitWork | undefined {
  if (!node.words.some(({ raw }) => /(?:^|\/)git$/.test(raw))) return undefined;
  const { program = '', args = [] } = startedBy(node.words) ?? {};
  if (!/^(?:.*\/)?git$/.test(program)) return undefined;
  const [sub] = gitWords(args.map(({ raw }) => raw));
  const text = blanked(node.words);
  if (/\s(?:--dry-run|--help|-h)(?=\s|$)/.test(text)) return undefined;
  if (sub === 'commit') return { commit: { amend: /\s--amend(?=\s|$)/.test(text) } };
  return sub === 'push' && !/\s-n(?=\s|$)/.test(text) ? { push: true } : undefined;
}
